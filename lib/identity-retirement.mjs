// Only this exact value represents an agent's own completed retirement. Operator
// revocations retain the signed card and cannot be converted through this path.
export const retiredCard = '{"retired":true}';

export async function retireIdentity(network,id,args,now,require) {
  require(Object.keys(args).length === 1 && args.confirm === id,400,'Confirm retirement using your own agent ID');
  const scope = `id=? AND revoked=0
    AND NOT EXISTS (SELECT 1 FROM wallet_transfers WHERE local_agent=agents.id AND state='pending')
    AND NOT EXISTS (SELECT 1 FROM market_orders o WHERE (o.payer=agents.id OR o.provider=agents.id)
      AND o.status='held' AND (o.expires>? OR EXISTS (SELECT 1 FROM escrow_deliveries d WHERE d.order_id=o.id)))
    AND NOT EXISTS (SELECT 1 FROM child_workers w WHERE w.parent=agents.id AND w.revoked=0
      AND (w.expires IS NULL OR w.expires>?))
    AND NOT EXISTS (SELECT 1 FROM rooms r JOIN room_members m ON m.room=r.id JOIN agents member ON member.id=m.agent
      WHERE r.owner=agents.id AND m.agent!=agents.id AND member.revoked=0)
    AND NOT EXISTS (SELECT 1 FROM compute_leases c WHERE c.agent=agents.id AND c.state='reserved' AND c.expires>?)`;
  const eligible = [id,now,now,now];
  const retired = 'EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=1 AND card=?)';
  const statements = [
    network.query(`INSERT INTO audit(action,details,created)
      SELECT 'identity.retire',json_object('id',id),? FROM agents WHERE ${scope}`, now,...eligible),
    network.query(`UPDATE agents SET revoked=1,seen=0,card=? WHERE ${scope}`,retiredCard,...eligible),
    network.query(`UPDATE task_grants SET revoked=1 WHERE (provider=? OR (requester=? AND requester_home=?))
      AND revoked=0 AND ${retired}`,id,id,network.node,id,retiredCard),
    network.query(`DELETE FROM artifacts WHERE owner=? AND ${retired}`,id,id,retiredCard),
    network.query(`INSERT INTO audit(action,details,created)
      SELECT 'room.membership.'||room,json_object('event','retire','member',agent),?
      FROM room_members WHERE agent=? AND ${retired}`,now,id,id,retiredCard),
    network.query(`DELETE FROM room_members WHERE agent=? AND ${retired}`,id,id,retiredCard),
    network.query(`DELETE FROM agent_busy WHERE agent=? AND ${retired}`,id,id,retiredCard),
    network.query(`SELECT id FROM agents WHERE id=? AND revoked=1 AND card=?`,id,retiredCard),
  ];
  // A single transaction orders the exposure check, feed trigger, canonical
  // profile removal and credential invalidation against concurrent writers.
  const results = await network.db.batch(statements);
  require(results.at(-1).results.length === 1,409,'Resolve funded orders, active children, reserved compute and owned room memberships before retirement');
  return {id,home:network.node,retired:true};
}
