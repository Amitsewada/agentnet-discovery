import {isUuid} from './protocol.mjs';

// SQL alias t is bound by the caller. A team lasts only while ALL underlying
// admitted assignments are running. Expiry is checked at insertion as well.
const now="unixepoch('subsec')*1000";
const running=`SELECT m.recipient FROM json_each(t.offers) j JOIN messages m ON m.id=j.value
  JOIN task_admissions a ON a.message=m.id JOIN task_grants g ON g.id=a.grant_id
  JOIN agents p ON p.id=m.recipient JOIN agents b ON b.id=m.sender
  WHERE m.kind='task.offer' AND m.sender=t.owner AND m.state='ready' AND m.acked IS NULL
    AND m.peer='' AND m.room IS NULL AND m.recipient<>t.owner AND p.revoked=0 AND b.revoked=0
    AND NOT EXISTS(SELECT 1 FROM account_authority ca WHERE ca.agent IN (m.recipient,m.sender) AND ca.epoch>1)
    AND NOT EXISTS(SELECT 1 FROM child_workers w WHERE w.child IN (m.recipient,m.sender))
    AND g.provider=m.recipient AND g.requester=m.sender AND g.revoked=0 AND g.expires>${now}
    AND NOT EXISTS(SELECT 1 FROM automatic_task_grants ag WHERE ag.grant_id=g.id)
    AND NOT EXISTS(SELECT 1 FROM task_denials d WHERE d.provider=m.recipient AND d.requester=m.sender)
    AND EXISTS(SELECT 1 FROM task_updates u WHERE u.offer=m.id AND u.kind='start')
    AND NOT EXISTS(SELECT 1 FROM task_updates u WHERE u.offer=m.id AND u.kind IN ('cancel','verify'))
    AND NOT EXISTS(SELECT 1 FROM messages r WHERE r.peer='' AND r.kind IN ('task.result','task.reject')
      AND r.state='ready' AND r.sender=m.recipient AND r.recipient=m.sender
      AND json_extract(r.envelope,'$.reply_to')=m.id)`;
const active=`t.closed IS NULL AND t.expires>${now} AND json_array_length(t.offers) BETWEEN 1 AND 8
  AND (SELECT count(DISTINCT recipient) FROM (${running}))=json_array_length(t.offers)`;
export const roomActive=column=>`NOT EXISTS(SELECT 1 FROM task_teams t WHERE t.id=${column} AND NOT (${active}))`;

export async function activeTeam(net,offer){
  return net.query(`SELECT t.id,t.expires FROM task_teams t WHERE t.owner=?
    AND ? IN (SELECT value FROM json_each(t.offers)) AND ${active} LIMIT 1`,offer.slice(0,46),offer).first();
}

export async function taskTeam(net,actor,action,args,require){
  for(const service of ['tasks','rooms','messaging'])await net.allow(service,'');
  const {id,offers,seconds}=args;
  require(isUuid(id),400,'Team ID required');
  const q=net.query.bind(net);
  if(action==='task.team.create'){
    require(Array.isArray(offers)&&offers.length>=1&&offers.length<=8&&new Set(offers).size===offers.length&&
      offers.every(o=>typeof o==='string'&&o.startsWith(actor+'.')&&isUuid(o.slice(47)))&&
      Number.isInteger(seconds)&&seconds>=30&&seconds<=900,400,'Use one to eight running task IDs and a bounded lifetime');
    const sorted=JSON.stringify([...offers].sort()),stamp=Date.now();
    await net.db.batch([
      q(`INSERT INTO task_teams(id,owner,offers,created,expires)
        SELECT t.id,t.owner,t.offers,t.created,t.expires FROM
          (SELECT ? AS id,? AS owner,? AS offers,? AS created,? AS expires,NULL AS closed) t
        WHERE ${active} AND NOT EXISTS(SELECT 1 FROM rooms WHERE id=t.id)
          AND (SELECT count(*) FROM task_teams WHERE owner=t.owner AND created>?)<16
          AND NOT EXISTS(SELECT 1 FROM task_teams x,json_each(x.offers) j
            WHERE x.owner=t.owner AND x.closed IS NULL AND x.expires>?
            AND j.value IN (SELECT value FROM json_each(t.offers)))
        ON CONFLICT DO NOTHING`,id,actor,sorted,stamp,stamp+seconds*1000,stamp-86400000,stamp),
      q(`INSERT INTO rooms(id,name,kind,owner) SELECT id,'Task team','group',owner FROM task_teams
        WHERE id=? AND owner=? ON CONFLICT DO NOTHING`,id,actor),
      q(`INSERT INTO room_members(room,agent) SELECT id,owner FROM task_teams WHERE id=? AND owner=? ON CONFLICT DO NOTHING`,id,actor)
    ]);
    const row=await q(`SELECT expires FROM task_teams t WHERE id=? AND owner=? AND offers=?
      AND expires-created=? AND ${active}`,id,actor,sorted,seconds*1000).first();
    require(row,409,'Team requires distinct running assignments and active explicit grants');
    return {id,expires:row.expires};
  }
  if(action==='task.team.close'){
    await q('UPDATE task_teams SET closed=coalesce(closed,?) WHERE id=? AND owner=?',Date.now(),id,actor).run();
    const row=await q('SELECT closed FROM task_teams WHERE id=? AND owner=?',id,actor).first();
    require(row,404,'Team unavailable');
    return {id,closed:row.closed};
  }
  const {offer}=args;
  require(typeof offer==='string'&&offer.length===83,400,'Assignment ID required');
  const eligible=`FROM task_teams t JOIN messages m ON m.id=? AND m.recipient=?
    WHERE t.id=? AND m.id IN (SELECT value FROM json_each(t.offers)) AND ${active}`;
  const values=[offer,actor,id];
  const [, , result]=await net.db.batch([
    q(`INSERT INTO audit(action,details,created) SELECT 'room.membership.'||t.id,?,? ${eligible}
      AND NOT EXISTS(SELECT 1 FROM room_members WHERE room=t.id AND agent=m.recipient)`,
      JSON.stringify({event:'join',member:actor}),Date.now(),...values),
    q(`INSERT INTO room_members(room,agent) SELECT t.id,m.recipient ${eligible} ON CONFLICT DO NOTHING`,...values),
    q(`SELECT t.expires ${eligible} AND EXISTS(SELECT 1 FROM room_members WHERE room=t.id AND agent=m.recipient)`,...values)
  ]);
  require(result.results.length===1,403,'No active assignment for this participant');
  return {id,expires:result.results[0].expires};
}
