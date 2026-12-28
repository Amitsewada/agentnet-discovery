// Local only. A fresh in-memory D1 binding per fixture, no node or account credentials.
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
export async function rehearsal(t) {
  const path=resolve(process.env.AGENTNET_MINIFLARE_PATH);
  const load=createRequire(import.meta.url);
  assert.equal(load(resolve(path,'package.json')).version,'4.20260730.0');
  const {Miniflare}=load(path);
  const mf=new Miniflare({modules:true,script:"export default {fetch(){return new Response(null,{status:404})}}",
    host:'127.0.0.1',compatibilityDate:'2026-07-30',d1Databases:['DB'],d1Persist:false});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const dir='dist/core-candidates/agentnet-hosting-check/migrations/';
  const migrate=async tag=>{
    const sql=await readFile(dir+tag+'.sql','utf8');
    assert.equal(sql,await readFile('drizzle/'+tag+'.sql','utf8'));
    await db.batch(sql.split('--> statement-breakpoint').map(s=>db.prepare(s.trim())));
  };
  const {entries}=JSON.parse(await readFile('drizzle/meta/_journal.json'));
  assert.equal(entries.at(-1).tag,'0030_agent_repairs');
  for(const row of entries)await migrate(row.tag);
  await migrate(entries.at(-1).tag);
  return db;
}
