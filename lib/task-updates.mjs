import {activeTeam} from './task-teams.mjs';
import {isAgent,isUuid} from './protocol.mjs';

const messageId = id => typeof id==='string' && id.length===83 && isAgent(id.slice(0,46)) &&
  id[46]==='.' && isUuid(id.slice(47));
const terminal = `SELECT id,kind FROM messages WHERE peer='' AND state='ready'
  AND kind IN ('task.result','task.reject') AND json_extract(envelope,'$.reply_to')=?
  AND sender=? AND recipient=?`;

// This journal contains metadata only. Message bodies, including intermediate
// results, still travel through the ordinary authenticated encrypted inbox.
export async function taskUpdates(net, actor, action, args, require) {
  await net.allow('tasks','');
  const {id,step,kind,percent=0,reference=null}=args;
  require(messageId(id),400,'Invalid task reference');
  const row=await net.query(`SELECT sender,recipient,acked FROM messages WHERE id=?
    AND peer='' AND kind='task.offer' AND state='ready' AND room IS NULL
    AND json_extract(envelope,'$.thread_id')=substr(id,48)
    AND (sender=? OR recipient=?)`,id,actor,actor).first();
  require(row && row.sender!==row.recipient,404,'Local threaded task unavailable');
  const parties=[id,row.recipient,row.sender];
  if(action==='task.timeline'){
    const [events,finished]=await net.db.batch([
      net.query('SELECT step,kind,percent,reference,created FROM task_updates WHERE offer=? ORDER BY step',id),
      net.query(terminal,...parties)
    ]);
    const updates=events.results, last=updates.at(-1), response=finished.results[0];
    const state=last?.kind==='cancel'?'cancelled':last?.kind==='verify'?'verified':
      response?.kind==='task.reject'?'rejected':response?'delivered':last?'running':'offered';
    const team=state==='running'?await activeTeam(net,id):null;
    return {id,state,updates,result:response?.id??null,nextStep:updates.length+1,...(team&&{team})};
  }
  const buyer=actor===row.sender;
  require(buyer?['cancel','verify'].includes(kind):['start','progress','intermediate'].includes(kind),
    403,'Wrong role for this task update');
  require(Number.isInteger(step)&&step>=1&&step<=(buyer?64:63)&&Number.isInteger(percent)&&
    (kind==='verify'?percent===100:kind==='cancel'||kind==='start'?percent===0:percent>=1&&percent<=99)&&
    (['intermediate','verify'].includes(kind)?messageId(reference):reference===null),400,'Invalid task update');
  const matches=e=>e.kind===kind && e.percent===percent && e.reference===reference;
  const fetch=()=>net.query('SELECT step,kind,percent,reference,created FROM task_updates WHERE offer=? AND step=?',id,step).first();
  const existing=await fetch();
  if(existing){
    require(matches(existing),409,'Task update conflict');
    return existing;
  }
  if(!buyer){
    await net.authorization.authorize(actor,{id,skill:args.skill,price:args.price});
    require((step===1)===(kind==='start'),409,'Start a task before reporting progress');
  }
  if(kind==='intermediate')await net.allow('messaging','');
  const condition=kind==='verify'?
    `EXISTS (SELECT 1 FROM messages WHERE id=? AND kind='task.result' AND peer='' AND state='ready'
      AND sender=? AND recipient=? AND json_extract(envelope,'$.reply_to')=?
      AND json_type(envelope,'$.resultSignature')='text')`:
    `NOT EXISTS (SELECT 1 FROM (${terminal})) AND NOT EXISTS
      (SELECT 1 FROM escrow_deliveries WHERE order_id=?) AND EXISTS
      (SELECT 1 FROM messages WHERE id=? AND acked IS NULL AND state='ready')`;
  const links=kind==='verify'?[reference,row.recipient,row.sender,id]:[...parties,id,id];
  const partial=kind==='intermediate'?` AND EXISTS (SELECT 1 FROM messages WHERE id=?
    AND kind='text' AND sender=? AND recipient=? AND state='ready' AND peer='' AND room IS NULL
    AND json_extract(envelope,'$.reply_to')=? AND json_extract(envelope,'$.thread_id')=?)`:'';
  await net.query(`INSERT INTO task_updates(offer,step,kind,percent,reference,created)
    SELECT ?,?,?,?,?,? WHERE ?=1+coalesce((SELECT max(step) FROM task_updates WHERE offer=?),0)
    AND NOT EXISTS(SELECT 1 FROM task_updates WHERE offer=? AND (kind IN ('cancel','verify') OR (?=0 AND percent>?)))
    AND EXISTS(SELECT 1 FROM agents WHERE id=? AND revoked=0)
    AND ${condition}${partial} ON CONFLICT DO NOTHING`,
    id,step,kind,percent,reference,Date.now(),step,id,id,Number(buyer),percent,actor,...links,
    ...(partial?[reference,row.recipient,row.sender,id,id.slice(47)]:[])).run();
  const saved=await fetch();
  require(saved&&matches(saved),409,'Task closed, stale step or invalid result reference');
  return saved;
}
