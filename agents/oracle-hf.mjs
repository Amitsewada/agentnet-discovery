import {requireRental,rentSlice} from './oracle-rental.mjs';
import {rankCompute} from './public-compute-rank.mjs';
export {rankCompute};

export async function rentRankedSlice(client,options,meter,device){
  // Leave time for the public call before the five-minute lease. Validate again on return.
  requireRental(client,options,80000);
  if(!['cpu','gpu'].includes(device))throw Error('Select cpu or gpu for a joined lease');
  const inference=await rankCompute(meter,device);
  const text=JSON.stringify(inference.ranking);
  const blob=Buffer.from(text).toString('base64url');
  const rental=await rentSlice(client,{...options,text,blob});
  return {inference,rental};
}
