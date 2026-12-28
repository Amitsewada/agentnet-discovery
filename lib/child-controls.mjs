import {isAgent} from './protocol.mjs';

// Suspension ends the exact lease. No action here creates or resumes a process.
// A new parent grant must pass the normal skill, policy and concurrency checks.
export async function suspendChild(net,parent,{child,expires},check) {
  check(isAgent(child)&&Number.isSafeInteger(expires)&&expires>0,400,'Exact child lease required');
  const now=Date.now();
  const guard=`EXISTS(SELECT 1 FROM child_workers WHERE child=? AND parent=? AND expires=?
    AND revoked=0 AND expires>?)`;
  const match=[child,parent,expires,now];
  const [event]=await net.db.batch([
    net.query(`INSERT INTO audit(action,details,created) SELECT 'child.suspend',?,? WHERE ${guard}`,
      JSON.stringify({parent,child,expires}),now,...match),
    net.query(`UPDATE task_grants SET revoked=1 WHERE provider=? AND revoked=0 AND ${guard}`,child,...match),
    net.query(`UPDATE agents SET seen=0 WHERE id=? AND ${guard}`,child,...match),
    // Match the same lease even if the wall clock crosses its expiry during this batch.
    net.query('UPDATE child_workers SET expires=0 WHERE child=? AND parent=? AND expires=? AND revoked=0 AND expires>?',
      ...match),
  ]);
  check(event.meta.changes>0,409,'No matching active lease');
  return {child,state:'suspended',leaseEnded:true,resumeWith:'child.grant'};
}

export async function childActivity(net,parent,{child,before=null,limit=25},check){
  check(isAgent(child)&&(before===null||Number.isSafeInteger(before)&&before>0)&&
    Number.isSafeInteger(limit)&&limit>=1&&limit<=50,400,'Invalid child activity page');
  const now=Date.now();
  const row=await net.query(`SELECT w.expires,w.revoked,w.skills,a.seen,a.revoked AS identityRevoked,
    json_extract(a.card,'$.expires') AS cardExpiry,coalesce(b.max_credits,0) AS cap,
    (SELECT coalesce(sum(o.price),0) FROM child_spending_orders s JOIN market_orders o ON o.id=s.order_id
       WHERE s.child=w.child AND (o.status='paid' OR (o.status='held' AND
       (o.expires>? OR EXISTS(SELECT 1 FROM escrow_deliveries d WHERE d.order_id=o.id))))) AS committed
    FROM child_workers w LEFT JOIN agents a ON a.id=w.child
    LEFT JOIN child_spending_limits b ON b.child=w.child AND b.lease_expires=w.expires
    WHERE w.child=? AND w.parent=?`,now,child,parent).first();
  check(row,404,'Child is unavailable to this parent');
  const events=await net.all(`SELECT id,action,created,json_extract(details,'$.expires') AS expires,
    json_extract(details,'$.maxCredits') AS maxCredits FROM audit
    WHERE action IN ('child.grant','child.end','child.revoke','child.suspend','child.budget')
      AND json_extract(details,'$.child')=? AND (? IS NULL OR id<?)
    ORDER BY id DESC LIMIT ?`,child,before,before,limit+1);
  const active=!row.revoked&&!row.identityRevoked&&row.expires>now;
  return {child,role:'specialist',skills:JSON.parse(row.skills),expires:row.expires,
    leaseActive:active,online:Boolean(active&&row.seen>now-120000&&row.cardExpiry>now),
    budget:{currency:'service-credit',limit:row.cap,committed:row.committed,
      remaining:active?Math.max(0,row.cap-row.committed):0},
    events:events.slice(0,limit),nextBefore:events.length>limit?events[limit-1].id:null};
}
