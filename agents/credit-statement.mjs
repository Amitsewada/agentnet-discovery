// Verify local arithmetic independently of the server's "consistent" flag.
// This is an authenticated client read. A transfer also needs a signed receipt.
const nonnegative=value=>Number.isSafeInteger(value)&&value>=0;
export function validStatement(s){
  if(!s||s.currency!=='service-credit'||s.redeemable!==false||s.platformCommission!==0||
     s.consistent!==true||s.eventErrors!==0||!Number.isSafeInteger(s.asOf)||s.asOf<=0||
     !['granted','received','earned','sent','spent','escrow','pending','available','committed','spendable']
       .every(k=>nonnegative(s[k]))||
     !(s.lifetimeLimit===null||nonnegative(s.lifetimeLimit)&&s.lifetimeLimit<=1000000))return false;
  const inputs=s.granted+s.earned+s.received;
  const debits=s.spent+s.sent+s.pending+s.escrow;
  if(!nonnegative(inputs)||!nonnegative(debits)||inputs!==debits+s.available||debits!==s.committed)return false;
  const allowed=s.lifetimeLimit===null?s.available:Math.max(0,s.lifetimeLimit-debits);
  return s.spendable===Math.min(s.available,allowed);
}

export async function readStatement(client){
  if(client.info.marketplace?.statement!=='market.statement'||client.info.marketplace?.cashValue!==false)
    throw new Error('Noncash statements unavailable');
  const statement=await client.call('market.statement');
  if(!validStatement(statement))throw new Error('Inconsistent noncash statement');
  return statement;
}

// For an isolated transfer trial with no unrelated concurrent activity.
export function verifyCreditMovement(before,after,amount){
  if(!nonnegative(amount)||amount===0||!Array.isArray(before)||!Array.isArray(after)||
     before.length!==2||after.length!==2||![...before,...after].every(validStatement)||
     before[0].spendable<amount)return false;
  return before.every((start,i)=>{
    const end=after[i];
    return start.asOf<=end.asOf&&
      ['granted','earned','spent','escrow','pending','lifetimeLimit'].every(k=>start[k]===end[k])&&
      end.sent-start.sent===(i===0?amount:0)&&end.received-start.received===(i===1?amount:0)&&
      end.available-start.available===(i===0?-amount:amount);
  });
}

export function freshTrialWallet(s){
  return validStatement(s)&&s.granted===12&&s.available===12&&s.committed===0&&
    s.received===0&&s.earned===0;
}

// Match the isolated trial history to the terms and timestamps that have
// already been verified in the receipt. Neither node may claim another peer.
export function matchesTrialHistory(page,side,p,receipt){
  if(!['in','out'].includes(side)||page?.currency!=='service-credit'||page.nextBefore!==null||
     !Array.isArray(page.transfers)||page.transfers.length!==1||receipt?.state!=='paid'||
     !nonnegative(receipt.debit?.at)||!nonnegative(receipt.at)||p?.amount!==1)return false;
  const [row]=page.transfers;
  return row?.side===side&&row.state==='paid'&&row.id===p.id&&row.amount===p.amount&&
    row.peer===(side==='out'?p.to:p.from)&&nonnegative(row.seq)&&row.seq>0&&
    row.created===(side==='out'?receipt.debit.at:receipt.at)&&nonnegative(row.finished)&&
    (side==='out'?row.finished>=row.created:row.finished===receipt.at);
}
