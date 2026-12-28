// Offline admission for a quiesced, exclusively owned local SQLite home.
// A plan contains no owner disclosures, raw account rows or wallet data.
import {createHash,randomUUID} from 'node:crypto';
import {statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {OwnerAssociationVerifier} from '../../agents/owner-association.mjs';
import {peerTransport} from '../../lib/peer-transport.mjs';
import {agentId,isUuid,sign,verify} from '../../lib/protocol.mjs';
import {localSchema,primaryConfiguration,primarySnapshot,verifyRecoverySchema} from './primary.mjs';
import {verifyInitialImage} from './standby.mjs';
import {recoveryLimit,signRecoveryRequest} from './wire.mjs';

const digest=text=>createHash('sha256').update(text).digest('hex');
const profile='agentnet-home-protection/1';
const requireValue=(ok,message)=>{if(!ok) throw new Error(message);};
const scoped=(plan,agent,role)=>[profile,role,agent,plan.id,plan.issued,plan.expires,plan.home,plan.issuer,
  plan.region,plan.primary,plan.standby,plan.replica,plan.image,plan.owners];
const localOnly=new Set(['agents','account_authority','agent_busy','audit','enrollment_windows','proofs',
  'market_listing_terms','market_listing_estimates','market_listings','market_rating_totals','market_wallets',
  'market_orders','credit_events','escrow_deliveries','market_order_estimates','market_order_terms','market_ratings',
  'presence_keys','retired_messages','rooms','messages','room_members','task_access_audit','task_denials',
  'task_grants','automatic_task_grants','task_admissions']);

function endpoints(env) {
  const urls=[env.PUBLIC_NODE_URL,env.RECOVERY_STANDBY_URL];
  if(env.RECOVERY_APPROVED_REPLICA_URL!==undefined) urls.push(env.RECOVERY_APPROVED_REPLICA_URL);
  const names=urls.map(value=>{
    const u=new URL(value);
    requireValue(u.protocol==='https:' && u.origin===value && !u.port &&
      /^[a-z0-9.-]+\.[a-z]{2,63}$/.test(u.hostname),'Expected approved HTTPS origins');
    return u.hostname;
  });
  requireValue(new Set(names).size===urls.length,'Duplicate homes');
  return urls;
}

export async function approveProtection(plan,expected,agent,role,identity) {
  requireValue(plan.profile===profile && isUuid(plan.id) && ['root','owner'].includes(role) &&
    plan.owners.some(([id])=>id===agent) && (role!=='root'||agentId(identity.pub)===agent) &&
    plan.issued<=Date.now() && plan.expires>Date.now() && plan.expires-plan.issued<=600000 &&
    ['home','issuer','primary','standby','region','replica','image'].every(k=>expected[k]===plan[k]),
    'Protection plan differs from approved scope');
  return {agent,role,signature:await sign(identity,scoped(plan,agent,role))};
}

async function inspect(db,owners,disclosures,env,id,issued) {
  const {settings,binding}=primaryConfiguration(env);
  const [primary,standby,replica=null]=endpoints(env);
  const home=settings.NODE_ID,issuer=binding[1];
  requireValue(isUuid(id) && Number.isSafeInteger(issued) && issued<=Date.now() && issued+600000>Date.now(),
    'Expired protection plan');
  requireValue(db.prepare('PRAGMA integrity_check').get().integrity_check==='ok' &&
    !db.prepare('PRAGMA foreign_key_check').get(),'Source integrity check failed');
  verifyRecoverySchema(db);
  requireValue(!db.prepare("SELECT name FROM sqlite_schema WHERE name='recovery_local'").get(),
    'Home is already protected');
  if(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='mailbox_stream_leases'").get())
    requireValue(!db.prepare('SELECT 1 FROM mailbox_stream_leases LIMIT 1').get(),'Close all streams first');
  const snapshot=primarySnapshot(db);
  const {tables}=snapshot;
  for(const [name,rows] of Object.entries(tables))
    requireValue(!rows.length || localOnly.has(name),'Unsupported home state in '+name);
  requireValue(tables.agents.length>0 && tables.agents.length<=64,'Expected 1–64 enrolled accounts');
  const image={epoch:1,sequence:1,previous:'',...snapshot};
  const pending=JSON.stringify(image);
  requireValue(Buffer.byteLength(pending)<=recoveryLimit,'Home exceeds checkpoint limit');
  await verifyInitialImage(image,settings);
  const associations=[],participants=[];
  let expires=issued+600000;
  for(const [agent,encoded,,revoked] of tables.agents) {
    const card=JSON.parse(encoded);
    const disclosure=disclosures.get(agent);
    requireValue(!revoked && !card.authority && disclosure && agent===agentId(card.pub),'Ineligible account or missing owner');
    const verifier=new OwnerAssociationVerifier(owners,{agent,home,issuer});
    const head=await verifier.requireCurrent(card,disclosure);
    expires=Math.min(expires,head.expires,card.expires);
    associations.push([agent,head.digest]);
    participants.push([agent,card.pub,disclosure.owner]);
  }
  const accounts=new Set(participants.map(([id])=>id));
  requireValue(tables.market_wallets.every(([id])=>accounts.has(id)),'Unrepresented wallet');
  const plan={profile,id,issued,expires,home,issuer,region:settings.NODE_REGION,primary,standby,replica,
    image:digest(pending),owners:associations};
  return {plan,participants,binding,pending,state:digest(JSON.stringify(snapshot))};
}

function verifyBackup(source,file,expected) {
  const prior=statSync(source,{bigint:true}),copy=statSync(file,{bigint:true});
  requireValue(copy.isFile() && (prior.dev!==copy.dev || prior.ino!==copy.ino),'Independent backup file required');
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    db.exec('BEGIN');
    verifyRecoverySchema(db);
    requireValue(db.prepare('PRAGMA integrity_check').get().integrity_check==='ok' &&
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='recovery_local'").get() &&
      digest(JSON.stringify(primarySnapshot(db)))===expected,'Backup differs from source home');
  } finally {db.close();}
}

async function offline(config,admission) {
  const env={...config.env};
  const disclosures=structuredClone(config.disclosures);
  const receipt=admission && structuredClone(admission);
  const activate=!!receipt;
  requireValue(config.stopped===true && typeof config.backupFile==='string' && config.regionalApproval===true,
    'Require stopped writers, a verified backup and data placement approval');
  for(const file of [env.DB_FILE,config.ownerFile]) requireValue(statSync(file).isFile(),'Existing files required');
  const db=new DatabaseSync(env.DB_FILE,{readOnly:!activate});
  let owners;
  try {
    owners=new DatabaseSync(config.ownerFile);
    requireValue(owners.prepare("SELECT 1 FROM pragma_table_info('private_owner_heads') WHERE name='authority'").get(),
      'Existing private owner registry required');
    owners.exec('BEGIN IMMEDIATE');
    db.exec(activate?'PRAGMA synchronous=FULL; BEGIN IMMEDIATE':'BEGIN');
    const {plan,binding,participants,pending,state}=await inspect(db,owners,disclosures,env,
      activate?receipt.plan.id:randomUUID(),activate?receipt.plan.issued:Date.now());
    verifyBackup(env.DB_FILE,config.backupFile,state);
    if(!activate) return plan;
    const {approvals}=receipt;
    requireValue(JSON.stringify(receipt.plan)===JSON.stringify(plan),'Protection plan or home changed');
    requireValue(Array.isArray(approvals) && approvals.length===2*participants.length,'Missing or extra approvals');
    for(const [agent,root,owner] of participants) {
      for(const [role,key] of [['owner',owner],['root',root]]) {
        const row=approvals.find(a=>a.agent===agent && a.role===role);
        requireValue(row && await verify(key,row.signature,scoped(plan,agent,role)),'Invalid protection consent');
      }
    }
    // Only an authenticated empty cursor may receive this first image. A
    // status probe carries no account data. The primary sends the staged
    // bytes only after committing its local fence and reconciling again.
    const init=await signRecoveryRequest(env.RECOVERY_REPLICA_KEY,plan.home,'status',{});
    const response=await (config.connect??peerTransport())(plan.standby+'/internal/recovery/status',
      {...init,signal:AbortSignal.timeout(9000)});
    requireValue(response.ok,'Recovery destination unavailable');
    const cursor=await response.json();
    requireValue(cursor.home===plan.home && cursor.issuer===plan.issuer && cursor.region===plan.region && cursor.owner==='primary' &&
      cursor.epoch===1 && cursor.sequence===0 && cursor.digest==='' &&
      (cursor.replica??null)===plan.replica,'Expected empty approved destination');
    requireValue(plan.expires>Date.now(),'Expired protection plan');
    const approval=digest(JSON.stringify(receipt));
    db.exec(localSchema+'; ALTER TABLE recovery_local ADD COLUMN approval TEXT; ALTER TABLE recovery_local ADD COLUMN replica TEXT');
    db.prepare("INSERT INTO recovery_local VALUES(1,?,0,'',?,?,?,?)")
      .run(JSON.stringify(binding),state,pending,approval,plan.replica);
    db.exec('COMMIT');
    return {home:plan.home,image:plan.image,approval,status:'pending-first-checkpoint'};
  } finally {
    // Closing rolls back uncommitted admission and releases both locks.
    owners?.close();
    db.close();
  }
}

export const planProtection=config=>offline(config);
export function stageProtection(config,plan,approvals) {
  return offline(config,{plan,approvals});
}
