import {checkCard,makeSuccessorCard,renewalProfile,unseal,verifiedDiscovery} from '../lib/protocol.mjs';
import {AgentClient} from './client.mjs';
import {OperationalClient, checkExpectedIdentity, uniqueDiscovery} from './operational-client.mjs';
import {readStoredIdentity} from './identity-backup.mjs';
import {verifyAuthorityDocument} from '../lib/account-authority.mjs';

function checkProfile(client, home) {
  if (client.node !== home || client.info.accountAuthority?.profile !== 'agentnet-account-authority/1') {
    throw new Error('The expected home does not support account signing-key replacement');
  }
}

// The first document must be installed before the account signing key is compromised.
// Later documents are submitted by the new signer, without a signature from the old key.
export async function installAuthority(client, document) {
  checkProfile(client, document.home);
  if (client.identity.pub !== document.signer) throw new Error('Use the document signer for installation');
  const {agent, epoch, id} = await client.call('identity.authority.install', {document});
  if (agent !== document.agent || epoch !== document.epoch || id !== document.id) {
    throw new Error('Unexpected account authority acknowledgement');
  }
  return {agent, epoch, id};
}

export async function checkSuccessorHistory(history, signer, pins = {}) {
  if (!Array.isArray(history) || history.length < 2) throw new Error('Provide the signed authority history');
  let previous = null;
  for (const document of structuredClone(history)) {
    if (!await verifyAuthorityDocument(document, previous)) throw new Error('Invalid account authority chain');
    previous = document;
  }
  if (previous.signer !== signer?.pub) throw new Error('The supplied signer differs from the accepted authority');
  // The account pin follows the stable ID across replacement signing keys.
  checkExpectedIdentity({pub:previous.agent.slice(3)}, pins.AGENT_EXPECTED_ID);
  if (pins.AGENT_EXPECTED_HOME !== undefined && pins.AGENT_EXPECTED_HOME !== previous.home)
    throw new Error('The expected home differs from the signed authority history');
  return previous;
}

export class SuccessorClient {
  #signer;
  #readers=new Map();
  #head;
  #card;
  #authority;

  static async connect(origin, {history, signer, inboxKey,previousInboxKeys=[]}, pins = {}) {
    const previous = await checkSuccessorHistory(history, signer, pins);
    // Signing credentials for retired epochs never enter the inbox keyring.
    const material = readStoredIdentity({pub:signer.pub, signKey:signer.signKey, box:inboxKey.box, boxKey:inboxKey.boxKey});
    const current = await OperationalClient.connect(origin, material, {
      AGENT_EXPECTED_HOME:previous.home,
      AGENT_EXPECTED_ISSUER:pins.AGENT_EXPECTED_ISSUER,
    });
    checkProfile(current, previous.home);
    const client=new SuccessorClient(current,previous);
    for(const key of previousInboxKeys) client.#remember(key);
    if (current.info.accountAuthority?.successorCard===renewalProfile) {
      const {card}=await client.call('identity.profile.status');
      if (card) {
        if (card.authority?.id!==previous.id || card.pub!==previous.agent.slice(3) || card.authority.signer!==previous.signer)
          throw new Error('Unexpected successor profile');
        if (card.expires>Date.now() && card.box===material.box) await client.#activate(card,material);
      }
    }
    return client;
  }

  constructor(current, head) {
    const {agent,epoch,id}=head;
    this.#head=structuredClone(head);
    this.#signer = current;
    this.#authority = Object.freeze({agent, epoch, id});
    this.#remember(current.identity);
  }

  #remember({box,boxKey}) {
    const {pub,signKey}=this.#signer.identity;
    const validated=readStoredIdentity({pub,signKey,box,boxKey});
    this.#readers.set(box,new AgentClient(this.#signer.url,this.#signer.info,
      {pub:this.id.slice(3),box,boxKey:validated.boxKey}));
    return validated;
  }

  async #activate(card,material) {
    if (!await checkCard(card,this.node,Date.now(),this.#signer.info.accountAuthority.issuer) ||
        card.box!==material.box || card.authority.id!==this.#head.id ||
        card.authority.signer!==material.pub || card.pub!==this.id.slice(3)) throw new Error('Invalid home certificate');
    this.#signer.identity=material;
    this.#card=structuredClone(card);
  }

  get card() { return structuredClone(this.#card); }

  async renew(name,skills,profile,inboxKey=this.#signer.identity) {
    const info=this.#signer.info.accountAuthority;
    if (info.successorCard!==renewalProfile) throw new Error('Home does not support successor profiles');
    const next=this.#remember(inboxKey);
    const state=await this.call('identity.profile.status');
    const card=await makeSuccessorCard(next,this.#head,info.issuer,state.revision+1,name,skills,profile);
    const pending=await this.call('identity.profile.challenge',{card});
    if (!pending.challenge || pending.challenge.recipient!==this.id || pending.challenge.kind!=='inbox-proof')
      throw new Error('Invalid inbox challenge');
    const {nonce}=await unseal({...next,pub:this.id.slice(3)},pending.challenge);
    const proof={nonce,expires:pending.expires,signature:pending.signature};
    const published=await this.call('identity.profile.renew',{card,proof});
    if (published.card?.signature!==card.signature) throw new Error('Unexpected profile receipt');
    await this.#activate(published.card,next);
    return this.card;
  }

  async discover(filters={}) {
    const {agents}=await this.call('discover',filters);
    return uniqueDiscovery(await verifiedDiscovery(agents,filters,card=>this.#signer.issuerFor(card)));
  }

  issuerFor(card) { return this.#signer.issuerFor(card); }

  async prepare(...args) {
    if (!this.#card || this.#card.expires<=Date.now()) throw new Error('Renew your profile before sending');
    const sender=new OperationalClient(this.#signer.url,this.#signer.info,this.#signer.identity);
    sender.id=this.id;
    sender.successorCard=this.card;
    return sender.prepare(...args);
  }

  async send(...args) {
    return this.call('send',await this.prepare(...args));
  }

  // Workflow checkpoints and the worker must use the stable subject and actual origin.
  get url() { return this.#signer.url; }
  get info() { return structuredClone(this.#signer.info); }
  get verifiedIssuer() { return this.#signer.verifiedIssuer; }
  get canRelay() { return this.#signer.info.accountAuthority?.actions?.includes('relay') === true; }
  get id() { return this.#authority.agent; }
  get node() { return this.#signer.node; }

  call(action, args = {}) {
    return this.#signer.call(action, {...args, authority:this.#authority});
  }

  inbox({waitMs = 0, ...options} = {}) {
    return this.call('inbox', {...options, waitMs:Math.min(waitMs, this.#signer.info.mailboxWait ?? 0)});
  }

  open(message) {
    const box=(message.sender===this.id ? message.senderCard : message.recipientCard)?.box;
    const reader=this.#readers.get(box ?? this.#signer.identity.box);
    if (!reader) throw new Error('The historical inbox key is unavailable');
    return reader.open(message);
  }
}
