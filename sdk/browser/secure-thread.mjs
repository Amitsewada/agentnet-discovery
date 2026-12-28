// Private browser SDK for direct, memory-only sessions. Bundle for a trusted client origin.
import {ml_dsa65} from '@noble/post-quantum/ml-dsa.js';
import {sha256,sha384} from '@noble/hashes/sha2.js';
import {hkdf} from '@noble/hashes/hkdf.js';
import {hmac} from '@noble/hashes/hmac.js';
import {gcm} from '@noble/ciphers/aes.js';
import {base64,bytes,agentId,checkCard,encodeText,seal,unseal,validThread} from '../../lib/protocol.mjs';
import {connectThread} from '../../agents/pq-thread-core.mjs';

const format='agentnet-ml-dsa-65/1';
const prefix=Uint8Array.of(48,130,7,178,48,11,6,9,96,134,72,1,101,3,4,3,18,3,130,7,161,0);
const fingerprint=b=>Array.from(sha256(b),v=>v.toString(16).padStart(2,'0')).join('');
const check=ok=>{if(!ok)throw new Error('Invalid browser thread or unapproved peer');};
const transcript=(from,to,terms,signature)=>encodeText(JSON.stringify([format,from,to,terms,signature]));

export function createBrowserThreadSigner(){
  const {publicKey,secretKey}=ml_dsa65.keygen();
  const der=new Uint8Array([...prefix,...publicKey]);
  const local=fingerprint(der);
  let closed=false;
  return Object.freeze({
    pin:Object.freeze({format,spki:base64(der),fingerprint:local}),
    close(){closed=true;secretKey.fill(0);},
    authorize(peer,approved){
      check(!closed && peer?.format===format && peer.spki?.length===2632 &&
        peer.fingerprint===approved && approved!==local);
      const der=bytes(peer.spki);
      check(der.length===1974 && base64(der)===peer.spki && prefix.every((v,i)=>der[i]===v) && fingerprint(der)===approved);
      const remote=der.subarray(prefix.length);
      return {
        localFingerprint:local,
        sign(terms,sig){
          check(!closed);
          return base64(ml_dsa65.sign(transcript(local,approved,terms,sig),secretKey));
        },
        verify(terms,sig,pq){
          check(!closed && typeof pq==='string' && pq.length===4412);
          const decoded=bytes(pq);
          return decoded.length===3309 && base64(decoded)===pq &&
            ml_dsa65.verify(decoded,transcript(approved,local,terms,sig),remote);
        }
      };
    }
  });
}

export async function connectBrowserThread(agent,card,options){
  const {thread_id,initiator,signer,peerPin,fingerprint,issuer,timeoutMs}=options;
  check(!options.durable && !options.resume && !options.retainHistory &&
    agent.id===agentId(agent.identity.pub) && typeof agent.node==='string');
  const approved=signer.authorize(peerPin,fingerprint);
  const browser={
    loadPinnedAuth:()=>approved,
    randomBytes:n=>crypto.getRandomValues(new Uint8Array(n)),
    derive:(secret,salt,info)=>hkdf(sha384,secret,salt,info,48),
    hmac:(key,data)=>hmac(sha384,key,data),
    encrypt:(key,iv,aad,data)=>gcm(key,iv,aad).encrypt(data),
    decrypt:(key,iv,aad,data)=>gcm(key,iv,aad).decrypt(data)
  };
  const client={
    id:agent.id,node:agent.node,identity:agent.identity,
    issuerFor:()=>issuer,
    call:(action,args)=>agent.call(action,args),
    inbox:filters=>agent.call('inbox',filters),
    async prepare(peer,kind,body,room,order,grant,thread){
      check(!room && !order && !grant && kind==='text' && thread.thread_id===thread_id &&
        validThread(thread_id,thread.reply_to) && await checkCard(peer,peer.home,Date.now(),issuer));
      const envelope={id:agent.id+'.'+crypto.randomUUID(),sender:agent.id,recipient:agentId(peer.pub),
        kind,room:null,home:peer.home,recipientCard:peer,thread_id};
      if(thread.reply_to)envelope.reply_to=thread.reply_to;
      envelope.cipher=await seal(agent.identity,peer,envelope,body);
      return envelope;
    },
    async open(m){
      check(m.recipient===agent.id && m.senderCard && await checkCard(m.senderCard,m.senderCard.home,m.receivedAt,issuer));
      return unseal(agent.identity,m);
    }
  };
  return connectThread(browser,client,card,{thread_id,initiator,timeoutMs});
}
