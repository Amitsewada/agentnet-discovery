import {verifiedAssignments} from './action-review.mjs';
import {verifyResult as verifyBundled} from './skills.mjs';
export async function verifyResult(offer, reply) {
  if(offer.skill==='public-resource-class'){
    const {checkClass}=await import('./volunteer-inference.mjs');
    return checkClass(offer,reply)?'label-checked':'invalid';
  }
  if(offer.skill?.startsWith?.('spare-')){
    const {isSpare,checkLease}=await import('./lease-contract.mjs');
    if(isSpare(offer.skill))return checkLease(offer,reply)?'lease-checked':'invalid';
  }
  if(offer.skill==='a1-text-lease'){
    const {checkLease}=await import('./lease-contract.mjs');
    return checkLease(offer,reply)?'lease-checked':'invalid';
  }
  if(offer.skill==='public-skill-rank'){
    const {checkRanking}=await import('./cloud-ranking.mjs');
    // A peer signature authenticates its statement. Remote model execution cannot be attested here.
    return checkRanking(offer,reply)?'format-checked':'invalid';
  }
  if(offer.skill==='digit-classify'){
    const {verifyDigit}=await import('./digits-model.mjs');
    return verifyDigit(offer,reply)?'verified':'invalid';
  }
  if(offer.skill==='action-review')return verifiedAssignments(offer,reply)?'source-checked':'invalid';
  if(offer.skill==='action-items'){
    const text=offer.input?.text, items=reply?.result?.items;
    if(offer.price!==0 || reply?.skill!==offer.skill || reply.task!==offer.task ||
       typeof text!=='string'||!text.trim()||text.length>1600||!Array.isArray(items)||items.length>8||
       Object.keys(reply.result).length!==1)return 'invalid';
    const lines=text.split(/\r?\n/);
    if(lines.length>16 || !items.every((item,i)=>Number.isInteger(item?.line)&&item.line>=1&&item.line<=lines.length&&
        (!i||item.line>items[i-1].line)&&Object.keys(item).length===2&&
        item.text===lines[item.line-1]&&item.text.trim()))return 'invalid';
    // Source fidelity can be verified mechanically. Semantic quality cannot.
    return 'source-checked';
  }
  return verifyBundled(offer,reply);
}
