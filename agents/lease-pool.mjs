import {DatabaseSync} from 'node:sqlite';
import {isAgent,isSlug,isUuid} from '../lib/protocol.mjs';
import {leaseSkill,slice,spareProfiles,isSpare,digest,validLeaseInput,checkLease} from './lease-contract.mjs';

// One active allocation on this operator's host. An uncertain execution is
// never automatically run a second time, including after a process restart.
export function openLeasePool(file,{compute,now=Date.now,profile=leaseSkill,provider,providerHome,homes=[]}){
  const spare=isSpare(profile),limits=spare?spareProfiles[profile]:slice;
  if(spare&&(!isAgent(provider)||!isSlug(providerHome)||!Array.isArray(homes)||!homes.length||
    !homes.every(isSlug)))throw Error('Expected an operator and explicit requester homes');
  if((!spare&&profile!==leaseSkill)||(limits.executions&&typeof compute!=='function'))throw Error('No compute provider');
  // A volatile lease never copies its block into SQLite. Only metadata and the checksum persist.
  const volatile=profile==='spare-ram-v1';
  let ram;
  const wipe=()=>{ram?.data.fill(0);ram=undefined;};
  const db=new DatabaseSync(file,{timeout:3000});
  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS a1_slices(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, opened INTEGER NOT NULL, expires INTEGER NOT NULL,
      state TEXT NOT NULL, checksum TEXT NOT NULL, payload BLOB, bytes INTEGER NOT NULL,
      input_hash TEXT, measured TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS a1_slot ON a1_slices((1))
      WHERE state IN ('reserved','running','completed');
    CREATE INDEX IF NOT EXISTS a1_opened ON a1_slices(opened);`);
  // Separate private operator file. Never attach spare triggers to a legacy Oracle pool.
  if(spare){
    try{
      db.exec(`CREATE TABLE IF NOT EXISTS spare_operator(
          slot INTEGER PRIMARY KEY CHECK(slot=1), binding TEXT NOT NULL, profile TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS spare_usage(
          lease TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, bytes INTEGER NOT NULL,
          elapsed_ms INTEGER, credits INTEGER NOT NULL CHECK(credits=0), PRIMARY KEY(lease,state));`);
      const binding=digest(JSON.stringify([providerHome,provider,profile]));
      db.prepare('INSERT OR IGNORE INTO spare_operator VALUES(1,?,?)').run(binding,profile);
      if(db.prepare('SELECT binding FROM spare_operator WHERE slot=1').get().binding!==binding)
        throw Error('State belongs to another provider, home or profile');
      db.function('lease_clock',()=>now());
      db.exec(`CREATE TRIGGER IF NOT EXISTS spare_start AFTER INSERT ON a1_slices
        BEGIN
          INSERT INTO spare_usage VALUES(NEW.id, NEW.state, lease_clock(),NEW.bytes,NULL,0);
        END;
        CREATE TRIGGER IF NOT EXISTS spare_change AFTER UPDATE OF state ON a1_slices
        WHEN NEW.state<>OLD.state
        BEGIN
          INSERT INTO spare_usage VALUES(NEW.id,NEW.state,lease_clock(),NEW.bytes,
            CASE WHEN NEW.state='completed' THEN json_extract(NEW.measured,'$.elapsedMs') ELSE NULL END,0);
        END;`);
    }catch(e){db.close();throw e;}
  }
  function sweep(){
    if(ram&&(ram.expires<=now()||!db.prepare("SELECT 1 FROM a1_slices WHERE id=? AND state='reserved'").get(ram.id)))wipe();
    return db.prepare(`UPDATE a1_slices SET state='expired', payload=NULL, measured=NULL
      WHERE expires<=? AND state IN ('reserved','running','completed')`).run(now()).changes;
  }
  sweep();
  // A busy database will be retried by the next tick. Reads also enforce expiry.
  const timer=setInterval(()=>{try{sweep();}catch{console.error('Lease cleanup unavailable');}},15000);
  timer.unref();
  function available(){
    sweep();
    return !db.prepare("SELECT 1 FROM a1_slices WHERE state IN ('reserved','running','completed') LIMIT 1").get()&&
      db.prepare('SELECT count(*) AS n FROM a1_slices WHERE opened>?').get(now()-86400000).n<6;
  }
  const get=(id,owner)=>db.prepare('SELECT * FROM a1_slices WHERE id=? AND owner=?').get(id,owner);
  async function execute(offer,allowed,controls,context){
    const {task,skill,input:i}=offer??{};
    const reject=reason=>({accepted:false,data:{task,reason}});
    if(context?.granted!==true||!isAgent(context.sender)||!isSlug(context.home)||
       (spare?(context.providerHome!==providerHome||context.provider!==provider||context.sender===provider||
         !homes.includes(context.home)):context.providerHome!==context.home)||skill!==profile||
       !Array.isArray(allowed)||!allowed.includes(skill)||offer.price!==0||!isUuid(task)||!validLeaseInput(i,profile))return reject('Invalid lease request');
    if(controls&&await controls.cancelled())return reject('Cancelled');
    sweep();
    const owner=digest(JSON.stringify(spare?[profile,providerHome,provider,context.home,context.sender]:[context.home,context.sender])),id=i.lease;
    const select=()=>get(id,owner);
    const start=now();
    if(i.op==='reserve'){
      const raw=Buffer.from(i.blob,'base64url'),padded=Buffer.alloc(volatile?limits.ramBytes:limits.storageBytes);
      raw.copy(padded);
      const added=db.prepare(`INSERT OR IGNORE INTO a1_slices(id,owner,opened,expires,state,checksum,payload,bytes)
        SELECT ?,?,?,?,'reserved',?,?,? WHERE
        (SELECT count(*) FROM a1_slices WHERE opened>?)<6 AND
        (SELECT count(*) FROM a1_slices WHERE opened>? AND owner=?)<2`)
        .run(id,owner,start,start+limits.seconds*1000,digest(i.blob),volatile?null:padded,raw.length,
          start-86400000,start-86400000,owner);
      if(volatile){
        if(added.changes){wipe();ram={id,data:padded,expires:start+limits.seconds*1000};}
        else padded.fill(0);
      }
    }
    let row=select();
    if(!row)return reject('Lease unavailable');
    const ok=(state,fields={})=>{
      const data={task,skill,result:{lease:id,price:0,state,expires:row.expires,...fields}};
      if(!checkLease(offer,data))throw Error('Unverified lease output');
      return {accepted:true,data};
    };
    if(i.op==='release'){
      db.prepare(`UPDATE a1_slices SET state='released',payload=NULL,measured=NULL
        WHERE id=? AND owner=? AND state IN ('reserved','completed','failed')`).run(id,owner);
      row=select();
      if(ram?.id===id)wipe();
      return ['released','expired'].includes(row.state)?ok(row.state):reject('Execution pending cleanup');
    }
    if(row.expires<=now())return reject('Expired');
    if(volatile&&ram?.id!==id)return reject('Volatile data unavailable');
    if(i.op==='reserve'&&row.state==='reserved'&&row.checksum===digest(i.blob))
      return ok('reserved',{limits,checksum:row.checksum});
    if(i.op==='read'&&['reserved','completed'].includes(row.state)){
      const blob=(volatile?ram.data:Buffer.from(row.payload)).subarray(0,row.bytes).toString('base64url');
      return ok(row.state,{blob,checksum:row.checksum});
    }
    if(i.op!=='run')return reject('Lease unavailable');
    const gpu=profile==='spare-gpu-v1';
    const hash=digest(gpu?JSON.stringify([i.a,i.b]):i.text);
    if(row.state==='completed'&&row.input_hash===hash)return ok('completed',JSON.parse(row.measured));
    // Include Docker create/start/removal deadlines before admitting a task.
    const claimed=db.prepare(`UPDATE a1_slices SET state='running',input_hash=?
      WHERE id=? AND owner=? AND state='reserved' AND expires>?`).run(hash,id,owner,now()+(gpu?45000:30000));
    if(!claimed.changes)return reject('Not enough time or lease already used');
    try{
      const outcome=gpu?await compute({task,a:i.a,b:i.b}):
        await compute({skill:'text-insights',price:0,task,input:{text:i.text}},['text-insights']);
      if(!outcome?.accepted||outcome.data?.task!==task||outcome.data.skill!==(gpu?profile:'text-insights')||
        (controls&&await controls.cancelled()))throw Error('Execution unavailable');
      const {words,characters}=outcome.data.result;
      const fields={...(gpu?{product:outcome.data.result.product}:{words,characters}),elapsedMs:Math.max(0,now()-start)};
      const answer=ok('completed',fields);
      const saved=db.prepare(`UPDATE a1_slices SET state='completed',measured=?
        WHERE id=? AND owner=? AND state='running' AND expires>?`).run(JSON.stringify(fields),id,owner,now());
      if(saved.changes===1)return answer;
    }catch{/* clear the allocation without leaking host errors */}
    db.prepare(`UPDATE a1_slices SET state='failed',payload=NULL WHERE id=? AND owner=? AND state='running'`).run(id,owner);
    return reject('Lease execution failed');
  }
  return {execute,sweep,available,close(){clearInterval(timer);wipe();db.close();}};
}
