// Optional local continuity for an intact ML-DSA key, even when the Ed25519 root was lost.
// The caller independently pins the original account policy, home issuer and initial fingerprint.
import {createPublicKey,sign,verify} from 'node:crypto';
import {agentId,checkCard,isKey} from '../lib/protocol.mjs';
import {verifyAuthorityDocument} from '../lib/account-authority.mjs';
import {openStore} from './pq-thread-store.mjs';
import {publicInfo,loadSigner} from './pq-auth.mjs';

const profile='agentnet-messaging-continuity/1';
const requireValue=(v,msg)=>{if(!v)throw new Error(msg);};
const validPin=f=>typeof f==='string' && /^[0-9a-f]{64}$/.test(f);
function publicKey(record){
  requireValue(record?.format==='agentnet-ml-dsa-65/1' && Object.keys(record).length===3 &&
    typeof record.spki==='string' && record.spki.length===2632,'Invalid public pin');
  const key=createPublicKey({format:'der',type:'spki',key:Buffer.from(record.spki,'base64url')});
  const info=publicInfo(key);
  requireValue(record.spki===info.spki && record.fingerprint===info.fingerprint,'Noncanonical public pin');
  return key;
}
async function checkSuccessor(prior,next,issuer,card,at=Date.now()){
  requireValue(await verifyAuthorityDocument(next,prior),'Invalid successor history');
  requireValue(isKey(issuer) && next.agent===agentId(card.pub) && card.authority?.signer===next.signer &&
    card.authority.id===next.id && card.authority.epoch===next.epoch &&
    await checkCard(card,next.home,at,issuer),'Invalid successor certificate');
}
function terms(role,{prior,next,issuer,card,from,to}){
  return Buffer.from(JSON.stringify([profile,role,prior.agent,prior.home,issuer,prior.guardians,
    prior.id,prior.epoch,prior.signer,next.id,next.epoch,next.signer,card.box,card.authority.revision,
    card.signature,card.certificate,from.fingerprint,to.fingerprint]));
}
function keys(value){
  const from=publicKey(value.from),to=publicKey(value.to);
  requireValue(value.from.fingerprint!==value.to.fingerprint,'Replacement key must be new');
  return [from,to];
}

// Invoke only after local approval of the exact transition. Each signer needs only its own private key.
export async function signMessagingTransition(path,role,proposal){
  requireValue(role==='from' || role==='to','Invalid continuity role');
  const copy=structuredClone(proposal);
  keys(copy);
  await checkSuccessor(copy.prior,copy.next,copy.issuer,copy.card);
  const signer=await loadSigner(path);
  requireValue(publicInfo(createPublicKey(signer)).fingerprint===copy[role].fingerprint,'Wrong continuity signer');
  return sign(null,terms(role,copy),signer).toString('base64url');
}
// Historical verification does not advance a trust store. Only advance() accepts a live change.
export async function verifyMessagingTransition(proposal,signatures,at=Date.now()){
  requireValue(Number.isSafeInteger(at) && at>0 && at<=Date.now()+60000,'Invalid observation time');
  const copy=structuredClone(proposal),sigs=structuredClone(signatures);
  const pair=keys(copy);
  await checkSuccessor(copy.prior,copy.next,copy.issuer,copy.card,at);
  for(const [i,role] of ['from','to'].entries()){
    const text=sigs?.[role];
    requireValue(typeof text==='string' && text.length===4412 && /^[\w-]+$/.test(text) &&
      verify(null,terms(role,copy),pair[i],Buffer.from(text,'base64url')),'Invalid continuity signature');
  }
  return copy.to.fingerprint;
}

export async function openMessagingPins({policy,issuer,fingerprint,originalInbox,durable,create=false}){
  const initial=structuredClone(policy);
  requireValue(typeof create==='boolean' && validPin(fingerprint) && isKey(issuer) && isKey(originalInbox) &&
    await verifyAuthorityDocument(initial),'Invalid trusted policy');
  const db=openStore(durable,[profile,initial.agent,initial.home,issuer,initial.id,initial.guardians,fingerprint,originalInbox],create);
  let state,busy=false,closed=false;
  try{
    if(create)db.save({head:initial,pin:fingerprint,used:[fingerprint],signers:[initial.signer],boxes:[originalInbox],ids:[initial.id]});
    state=db.load();
  }catch(e){db.close();throw e;}
  function close(){closed=true;db.close();}
  async function exclusive(fn){
    requireValue(!closed && !busy,'Continuity store closed or busy');
    busy=true;
    try{return await fn();}finally{busy=false;}
  }
  return Object.freeze({close,
    // A fresh, authenticated, uncached discovery card is required. Never take prior or issuer from the bundle.
    advance({next,card,from,to,signatures}){
      return exclusive(async()=>{
        const input=structuredClone({prior:state.head,issuer,next,card,from,to});
        requireValue(state.pin===input.from.fingerprint && !state.used.includes(input.to.fingerprint) &&
          !state.signers.includes(input.next.signer) && !state.ids.includes(input.next.id) &&
          !state.boxes.includes(input.card.box),'Unexpected, replayed or retired key');
        const pin=await verifyMessagingTransition(input,signatures);
        requireValue(!closed && Date.now()<input.card.expires,'Continuity no longer current');
        const updated={head:input.next,pin,used:[...state.used,pin],signers:[...state.signers,input.next.signer],
          boxes:[...state.boxes,input.card.box],ids:[...state.ids,input.next.id]};
        try{db.save(updated);}catch(e){close();throw e;}
        state=updated;
        return pin;
      });
    },
    fingerprintFor(value){
      return exclusive(async()=>{
        const card=structuredClone(value),a=card.authority;
        requireValue(state.head.agent===agentId(card.pub) &&
          (state.head.epoch===1 ? !a && card.box===originalInbox : a?.id===state.head.id && a.epoch===state.head.epoch &&
            a.signer===state.head.signer && card.box===state.boxes.at(-1)) &&
          await checkCard(card,initial.home,Date.now(),issuer) && !closed,'Card does not match approved messaging key');
        return state.pin;
      });
    }
  });
}