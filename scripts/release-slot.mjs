// One self-hosted process per SQLite database. The local operator provisions
// ONE trusted self-contained ESM build. Nothing on the wire can set its path,
// change its pin or authorize a download. This is not a plugin sandbox.
import {createHash} from 'node:crypto';
import {readdirSync,readFileSync} from 'node:fs';
import {readFile,lstat} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {reviewers} from '../lib/contributions.mjs';
import {isSlug,isUuid} from '../lib/protocol.mjs';
const hour=3600000;
const sha=bytes=>createHash('sha3-256').update(bytes).digest('hex');
function verify(ok){if(!ok)throw Error('Release precondition failed')}

// Bind the base to the existing lib source set, independent of its installation path.
export function baseFingerprint(){
  const root=new URL('../lib/',import.meta.url);
  const entries=readdirSync(root).filter(name=>name.endsWith('.mjs')).sort();
  verify(entries.includes('network.mjs'));
  return sha(JSON.stringify(entries.map(name=>[name,sha(readFileSync(new URL(name,root)))])));
}

export function releaseSlot(env,baseline,assets,transport){
  const {DB:db,NODE_ID:node,NODE_REGION:region,AGENTNET_RELEASE_FILE:file,
    AGENTNET_RELEASE_DIGEST:digest,AGENTNET_CURRENT_BUILD:base}=env;
  const trusted=reviewers(env);
  verify(env.ENABLE_AGENT_REPAIRS==='1'&&trusted.length>=2&&isAbsolute(file)&&
    [digest,base].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x))&&base!==digest&&
    isSlug(node)&&region&&region!=='UNSPECIFIED'&&base===baseFingerprint());
  const query=(sql,...args)=>db.prepare(sql).bind(...args);
  const setActive=active=>{env.releaseSlot=Object.freeze({node,region,digest,base,active})};
  setActive(false);
  let current=baseline,live,pending,stopped=false;
  async function marker(row,state,previous,ids=[]){
    const now=Date.now();
    const [update]=await db.batch([
      query(`UPDATE agent_repairs SET discussion=json_set(discussion,'$.release',json(?)),version=version+1
        WHERE id=? AND winner=? AND outcome='selected' AND version=?
        AND coalesce(json_extract(discussion,'$.release.state'),'')=?
        AND (?=0 OR (closes<=? AND closes>? AND
          (SELECT count(*) FROM agents WHERE revoked=0 AND id IN (SELECT value FROM json_each(?))
           AND id NOT IN (SELECT child FROM child_workers WHERE child IS NOT NULL))=?))`,
        JSON.stringify({digest,base,state,at:now}),row.id,row.winner,row.version,previous,
        ids.length,now,now-hour,JSON.stringify(ids),ids.length),
      query("INSERT INTO audit(action,details,created) SELECT 'repair.release',?,? WHERE changes()=1",
        JSON.stringify({round:row.id,digest,base,state}),now)
    ]);
    verify(update.meta.changes===1);
    row.version++;
  }
  function approved(row,data){
    const selected=data.solutions.find(s=>s.id===row.winner);
    verify(isUuid(row.id)&&isUuid(row.winner)&&row.closes-row.created===3*hour&&
      selected?.operation==='release'&&selected.target===digest&&selected.base===base&&
      selected.home===node&&selected.region===region&&!selected.patch&&!selected.revision&&
      selected.author!==row.author&&selected.at>=row.created&&selected.at<row.closes-hour);
    const excluded=new Set([row.author,...data.solutions.map(s=>s.author)]);
    const voters=new Set(data.votes.map(v=>v.author));
    verify(voters.size===data.votes.length&&data.votes.every(v=>!excluded.has(v.author)&&
      v.id===v.author&&v.at>=row.closes-hour&&v.at<row.closes));
    const yes=data.votes.filter(v=>v.choice===selected.id);
    verify(yes.length*2>voters.size&&yes.filter(v=>trusted.includes(v.author)).length>=2);
    return [row.author,selected.author,...yes.map(v=>v.author)];
  }
  async function probe(app){
    for(const path of ['/api/info','/api/repairs/status']){
      const res=await app.fetch(new Request('https://localhost'+path),env,{remoteAddress:'127.0.0.1'});
      verify(res.ok);
      const info=await res.json();
      verify(info.node===node&&(path==='/api/info'?info.protocol==='agentnet/1'&&info.region===region:
        info.protocol==='agent-repair/1'));
    }
  }
  async function rollback(row,state){
    current=baseline;live=null;setActive(false);stopped=true;
    await marker(row,'rolled-back',state);
  }
  async function healthy(app){
    let timer;
    try{
      await Promise.race([probe(app),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Health check timed out')),5000);
      })]);
    }finally{clearTimeout(timer)}
  }
  async function check(){
    if(stopped)return;
    if(!live&&await query("SELECT 1 FROM policies WHERE target IN ('*',?,?) AND service='contributions' AND restricted=1",node,region).first())return;
    if(live){
      try{await healthy(current)}catch{await rollback(live,'active')}
      return;
    }
    const row=await query(`SELECT * FROM agent_repairs WHERE outcome='selected' AND category IN ('bug','glitch')
      AND EXISTS (SELECT 1 FROM json_each(discussion,'$.solutions') WHERE json_extract(value,'$.id')=winner
        AND json_extract(value,'$.operation')='release' AND json_extract(value,'$.target')=?
        AND json_extract(value,'$.base')=?)
      ORDER BY json_type(discussion,'$.release') IS NOT NULL DESC,closes DESC LIMIT 1`,digest,base).first();
    if(!row)return;
    const data=JSON.parse(row.discussion);
    const previous=data.release?.state;
    if(previous==='rolled-back'){stopped=true;return}
    if(previous==='checking')return rollback(row,previous);
    const ids=approved(row,data);
    if(!previous){
      if(Date.now()>=row.closes+hour)return;
      await marker(row,'checking','',ids);
    }else verify(previous==='active'&&data.release.digest===digest&&data.release.base===base);
    try{
      const meta=await lstat(file);
      verify(meta.isFile()&&meta.size>0&&meta.size<8*1024*1024);
      const bytes=await readFile(file);
      verify(sha(bytes)===digest);
      // Import the exact approved bytes, never reopen a mutable path after verification.
      const mod=await import('data:text/javascript;base64,'+bytes.toString('base64'));
      const candidate=mod.createNetwork(assets,transport);
      verify(['fetch','prepareAgentSocket','retry'].every(k=>typeof candidate[k]==='function'));
      await healthy(candidate);
      if(!previous)await marker(row,'active','checking',ids);
      current=candidate;live=row;setActive(true);
    }catch{await rollback(row,previous||'checking')}
  }
  return {
    refresh(){
      pending??=check().catch(()=>console.warn('Release check deferred')).finally(()=>{pending=undefined});
      return pending;
    },
    drain:()=>pending,
    fetch:(...args)=>current.fetch(...args),
    retry:(...args)=>current.retry(...args),
    prepareAgentSocket:(...args)=>current.prepareAgentSocket(...args)
  };
}
