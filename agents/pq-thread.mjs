// Private Node adapter. Keep native cryptography and optional local encrypted checkpoints.
import {createCipheriv,createDecipheriv,createHmac,hkdfSync,randomBytes} from 'node:crypto';
import {loadPinnedAuth} from './pq-auth.mjs';
import {connectThread} from './pq-thread-core.mjs';
export {threadSuite,maxBodyBytes,replayWindow} from './pq-thread-core.mjs';

const nodePlatform={
  loadPinnedAuth,randomBytes,
  hmac:(key,data)=>createHmac('sha384',key).update(data).digest(),
  derive:(secret,salt,info)=>Buffer.from(hkdfSync('sha384',secret,salt,info,48)),
  encrypt(key,nonce,aad,bytes){
    const cipher=createCipheriv('aes-256-gcm',key,nonce);
    cipher.setAAD(aad);
    return Buffer.concat([cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
  },
  decrypt(key,nonce,aad,raw){
    const decipher=createDecipheriv('aes-256-gcm',key,nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(raw.subarray(-16));
    const plain=decipher.update(raw.subarray(0,-16));
    try{decipher.final();return plain;}catch(e){plain.fill(0);throw e;}
  },
  async openStore(...args){
    const {openStore}=await import('./pq-thread-store.mjs');
    return openStore(...args);
  }
};
export function connectSecureThread(client,peerCard,options){
  return connectThread(nodePlatform,client,peerCard,options);
}
