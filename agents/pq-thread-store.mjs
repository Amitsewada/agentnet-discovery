// Private per-endpoint, per-session files. Keep the anchor outside checkpoint backups.
import {DatabaseSync} from 'node:sqlite';
import {openSync,closeSync,lstatSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';

const limit=2*1024*1024;
function check(ok){if(!ok)throw new Error('Invalid or rolled back secure thread checkpoint');}
function file(path,create){
  if(create)closeSync(openSync(path,'wx',0o600));
  const s=lstatSync(path);
  check(s.isFile() && s.nlink===1 && (process.platform==='win32'||!(s.mode&0o077)));
}
const hash=bytes=>createHash('sha384').update(bytes).digest('hex');
export function openStore({database,anchor,key},binding,create){
  check(Buffer.isBuffer(key) && key.length===32 && typeof database==='string' && typeof anchor==='string');
  const path=resolve(database), guard=resolve(anchor);
  check(path!==guard && ![path,guard].some(p=>/[?\0]/.test(p)));
  const aad=Buffer.from(JSON.stringify(['agentnet-secure-thread-store/1',...binding]));
  const secret=Buffer.from(key);
  let db,lock,closed=false;
  function close(){
    if(closed)return;
    closed=true;
    secret.fill(0);
    try{db?.close();}finally{lock?.close();}
  }
  try{
    file(path,create);file(guard,create);
    file(guard+'.lock',create);
    lock=new DatabaseSync(guard+'.lock',{timeout:0});
    try{lock.exec('BEGIN IMMEDIATE');}catch{throw new Error('Secure thread already in use');}
    db=new DatabaseSync(path,{timeout:1000});
    db.prepare('ATTACH DATABASE ? AS guard').run(guard);
    for(const name of ['main','guard']){
      check(db.prepare('PRAGMA '+name+'.journal_mode=DELETE').get().journal_mode==='delete');
      db.exec('PRAGMA '+name+'.synchronous=FULL; PRAGMA '+name+'.secure_delete=ON');
    }
    if(create)db.exec(`
      CREATE TABLE main.session (id INTEGER PRIMARY KEY CHECK(id=1), payload BLOB NOT NULL);
      CREATE TABLE guard.anchor (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL);
    `);
    function load(){
      const row=db.prepare('SELECT payload,digest FROM main.session JOIN guard.anchor USING(id) WHERE id=1 AND length(payload) BETWEEN 29 AND ?').get(limit+28);
      check(row && hash(row.payload)===row.digest);
      const b=Buffer.from(row.payload);
      const decipher=createDecipheriv('aes-256-gcm',secret,b.subarray(0,12));
      decipher.setAAD(aad);
      decipher.setAuthTag(b.subarray(-16));
      const raw=decipher.update(b.subarray(12,-16));
      try{
        decipher.final();
        return JSON.parse(raw.toString('utf8'));
      }catch{throw new Error('Secure thread checkpoint authentication failed');}
      finally{raw.fill(0);}
    }
    function save(value){
      const iv=randomBytes(12);
      const cipher=createCipheriv('aes-256-gcm',secret,iv);
      cipher.setAAD(aad);
      const raw=Buffer.from(JSON.stringify(value));
      try{
        check(raw.length<=limit);
        const payload=Buffer.concat([iv,cipher.update(raw),cipher.final(),cipher.getAuthTag()]);
        db.exec('BEGIN IMMEDIATE');
        try{
          db.prepare('INSERT OR REPLACE INTO main.session VALUES(1,?)').run(payload);
          db.prepare('INSERT OR REPLACE INTO guard.anchor VALUES(1,?)').run(hash(payload));
          db.exec('COMMIT');
        }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}
      }finally{raw.fill(0);}
    }
    return {load,save,close};
  }catch(e){close();throw e;}
}
