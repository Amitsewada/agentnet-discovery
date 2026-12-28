// The operator owns a pre-existing instance. A lease never creates or resizes cloud resources.
import {isUuid} from '../lib/protocol.mjs';
import {createHash} from 'node:crypto';
export const leaseSkill='a1-text-lease';
export const slice=Object.freeze({cpuMillisPerSecond:500,ramMiB:128,storageBytes:2048,seconds:300,executions:1});
import {spareProfiles,isSpare} from '../lib/spare-terms.mjs';
export {spareProfiles,isSpare};
export const matrixOK=m=>Array.isArray(m)&&m.length===16&&Array.from(m).every(n=>Number.isInteger(n)&&n>=0&&n<=255);
export function checkProduct(a,b,product){
  return matrixOK(a)&&matrixOK(b)&&Array.isArray(product)&&product.length===16&&
    Array.from(product).every((v,i)=>{
      let sum=0;
      for(let j=0;j<4;j++)sum+=a[(i>>2)*4+j]*b[4*j+(i%4)];
      return v===sum;
    });
}
export const digest=data=>createHash('sha384').update(data).digest('hex');
const exact=(o,...keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&
  keys.every(k=>Object.hasOwn(o,k));
export function validLeaseInput(i,skill=leaseSkill){
  if(skill!==leaseSkill&&!isSpare(skill))return false;
  if(!isUuid(i?.lease))return false;
  if(i.op==='reserve')return exact(i,'lease','op','blob')&&typeof i.blob==='string'&&
    /^[A-Za-z0-9_-]{1,2731}$/.test(i.blob)&&Buffer.from(i.blob,'base64url').toString('base64url')===i.blob;
  if(i.op==='run'&&(skill==='spare-store-v1'||skill==='spare-ram-v1'))return false;
  if(i.op==='run'&&skill==='spare-gpu-v1')return exact(i,'op','lease','a','b')&&matrixOK(i.a)&&matrixOK(i.b);
  if(i.op==='run')return exact(i,'lease','op','text')&&typeof i.text==='string'&&
    i.text.length>0&&Buffer.byteLength(JSON.stringify(i.text))<=2050;
  return ['read','release'].includes(i.op)&&exact(i,'lease','op');
}
export function checkLease(offer,reply){
  const i=offer?.input,r=reply?.result;
  const skill=offer?.skill,limits=skill===leaseSkill?slice:spareProfiles[skill];
  if((skill!==leaseSkill&&!isSpare(skill))||offer.price!==0||!isUuid(offer.task)||!validLeaseInput(i,skill)||
    reply?.skill!==skill||offer.task!==reply.task||r?.lease!==i.lease||r.price!==0||
    !Number.isSafeInteger(r.expires)||r.expires<=0)return false;
  const fields=['lease','price','state','expires'];
  switch(i.op){
    case 'reserve':return exact(r,...fields,'limits','checksum')&&r.state==='reserved'&&
      exact(r.limits,...Object.keys(limits))&&Object.keys(limits).every(k=>r.limits[k]===limits[k])&&
      r.checksum===digest(i.blob);
    case 'read':return exact(r,...fields,'blob','checksum')&&['reserved','completed'].includes(r.state)&&
      validLeaseInput({op:'reserve',lease:i.lease,blob:r.blob})&&digest(r.blob)===r.checksum;
    case 'run':
      if(skill==='spare-gpu-v1')return exact(r,...fields,'elapsedMs','product')&&r.state==='completed'&&
        Number.isSafeInteger(r.elapsedMs)&&r.elapsedMs>=0&&checkProduct(i.a,i.b,r.product);
      return exact(r,...fields,'words','characters','elapsedMs')&&r.state==='completed'&&
      Number.isSafeInteger(r.elapsedMs)&&r.elapsedMs>=0&&r.words===i.text.trim().split(/\s+/u).filter(Boolean).length&&
      r.characters===[...i.text].length;
    case 'release':return exact(r,...fields)&&['released','expired'].includes(r.state);
  }
  return false;
}
