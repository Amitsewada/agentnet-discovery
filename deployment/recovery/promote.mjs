import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { SignedFederation } from '../../lib/federation.mjs';
import { peerTransport } from '../../lib/peer-transport.mjs';
import { isKey, isSlug } from '../../lib/protocol.mjs';
import { readPins } from '../../scripts/verify-node-preflight.mjs';
import { signRecoveryRequest } from './wire.mjs';

const pause = 5000;
const lifetime = 600_000;
const failuresRequired = 3;
const transportDown = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT']);

function requireValue(condition, reason) {
  if (!condition) throw new Error(reason);
}

function validatePins({ primary, standby }) {
  for (const pin of [primary, standby]) {
    requireValue(pin && isSlug(pin.node) && isKey(pin.pub) && pin.region === 'EU', 'Invalid recovery pin');
    const u = new URL(pin.url);
    requireValue(u.protocol === 'https:' && !u.port && /^[a-z0-9.-]+\.[a-z]{2,63}$/.test(u.hostname) &&
      (pin.url === u.origin || (pin.url === u.origin + u.pathname && /^\/[a-z0-9][a-z0-9-]{0,62}$/.test(u.pathname))),
    'Recovery requires a pinned public HTTPS endpoint');
  }
  requireValue(primary.node === standby.node && primary.pub === standby.pub &&
    new URL(primary.url).hostname !== new URL(standby.url).hostname, 'Invalid recovery host pair');
}

async function probe(pin, connect) {
  // Only an actual upstream HTTP outage counts. A malformed or oversized HTTP 200
  // descriptor must never be translated into a reason to promote.
  const checkedConnect = async (url, init) => {
    const response = await connect(url, { ...init, signal: AbortSignal.timeout(12_000),
      headers: { ...init.headers, 'user-agent': 'AgentNet-Recovery/1' } });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error('Endpoint unavailable'), { upstreamStatus: response.status });
    }
    return response;
  };
  const federation = new SignedFederation({ connect: checkedConnect }, { hosts: [new URL(pin.url).hostname], mounted: [pin.url] }, {},
    ok => { if (!ok) throw new Error('Invalid primary descriptor'); });
  const challenge = crypto.randomUUID();
  const started = Date.now();
  let doc;
  try {
    doc = await federation.exchange(pin.url, '/.well-known/agentnet-node?challenge=' + challenge,
      { headers: { accept: 'application/json', 'cache-control': 'no-store' } });
  } catch (error) {
    if ([502, 503, 504].includes(error.upstreamStatus)) return error.upstreamStatus;
    if (transportDown.has(error.code)) return error.code;
    if (['TimeoutError','AbortError'].includes(error.name) || error.code === 'ABORT_ERR') return 'inconclusive';
    throw new Error('Recovery stopped because the endpoint did not provide an approved outage signal');
  }
  requireValue(doc && ['pub','node','url','region'].every(k => doc[k] === pin[k]) &&
    doc.issued >= started - 60_000 && await federation.verified(doc, challenge), 'Signed node challenge failed');
  return null;
}

export async function verifyRecoveryEndpoint(pin) {
  return await probe(pin, peerTransport()) === null;
}

function checkState(state, home) {
  requireValue(state?.home === home.node && state.region === home.region && Number.isSafeInteger(state.sequence) &&
    state.sequence > 0 && /^[a-f0-9]{64}$/.test(state.digest) &&
    ((state.owner === 'primary' && state.epoch === 1) || (state.owner === 'standby' && state.epoch === 2)),
    'Witness did not confirm a committed recovery checkpoint');
  return state;
}

export async function watchRecovery(pins, keys, { connect = peerTransport(), wait = sleep,
  now = Date.now, report = () => {}, retiredDrill, plannedOnly=false } = {}) {
  validatePins(pins);
  const { primary, standby } = pins;
  requireValue(typeof keys?.replicaKey === 'string' && typeof keys?.promotionKey === 'string' &&
    keys.replicaKey.length >= 32 && keys.promotionKey.length >= 32 && keys.replicaKey !== keys.promotionKey,
    'Two distinct recovery credentials are required');
  async function control(action, payload) {
    const key = ['promote','handover'].includes(action) ? keys.promotionKey : keys.replicaKey;
    const init = await signRecoveryRequest(key, standby.node, action, payload);
    init.headers['user-agent'] = 'AgentNet-Recovery/1';
    const res = await connect(standby.url + '/internal/recovery/' + action, { ...init, signal: AbortSignal.timeout(15_000) });
    requireValue(res.ok, 'Witness rejected the recovery request');
    return checkState(await res.json(), standby);
  }
  // Planned handover is separate from the outage protocol. No failed
  // probes or missing ballots are ever counted as a vote.
  if(plannedOnly){
    requireValue(!retiredDrill,'Planned handover cannot use drill evidence');
    const current=await control('status',{});
    if(current.owner==='standby'){
      requireValue(await probe(standby,connect)===null,'Active standby identity unavailable');
      return {state:'active',sequence:current.sequence};
    }
    if(!current.handover)return {state:'waiting'};
    requireValue(current.issuer===standby.pub&&current.handover.target===standby.url&&
      current.handover.expires>now(),'Standby identity or mandate mismatch');
    requireValue(await probe(primary,connect)===null,'Healthy primary not confirmed');
    const {sequence,digest}=current;
    let after;
    try{after=await control('handover',{epoch:1,sequence,digest})}
    catch{after=await control('status',{})}
    requireValue(after.owner==='standby'&&after.epoch===2&&after.sequence===sequence&&after.digest===digest,
      'Handover did not confirm the exact checkpoint');
    requireValue(await probe(standby,connect)===null,'Promoted standby identity unavailable');
    return {state:'promoted',sequence,report:current.handover.id};
  }
  if (!retiredDrill) requireValue(await probe(primary, connect) === null, 'Arming requires a healthy signed primary');
  let cursor = await control('status', {});
  requireValue(cursor.owner === 'primary', 'Arming requires the original home to own the checkpoint');
  if (retiredDrill) {
    const { retirement, armed } = retiredDrill;
    // Trusted local records furnished by the operator of the disposable test service.
    // These records are never accepted from the public network or an agent.
    requireValue(armed?.event === 'armed' && armed.home === primary.node && armed.epoch === 1 &&
      Number.isSafeInteger(armed.sequence) && armed.sequence > 0 && armed.sequence <= cursor.sequence &&
      /^[a-f0-9]{64}$/.test(armed.digest) && (cursor.sequence !== armed.sequence || cursor.digest === armed.digest) &&
      retirement?.requested === true && retirement.volumeRemoved === true && retirement.exit === -15 &&
      /^home-[a-z0-9_]+$/.test(retirement.instance) && Date.parse(armed.at) <= Date.parse(retirement.at) &&
      Date.parse(retirement.at) <= now() && now() - Date.parse(retirement.at) <= lifetime,
    'Expected a recent confirmed retirement and original local arming record');
  }
  const record = (event, state, additional = {}) => report({ event, at: new Date(now()).toISOString(), home: primary.node,
    sequence: state.sequence, digest: state.digest, epoch: state.epoch, ...additional });
  record(retiredDrill ? 'resumed-after-retirement' : 'armed', cursor);
  const until = now() + lifetime;
  let failures = 0;
  while (now() + pause < until) {
    await wait(pause);
    const failure = await probe(primary, connect);
    if (failure === null || failure === 'inconclusive') { failures = 0; continue; }
    const latest = await control('status', {});
    requireValue(latest.owner === 'primary' && latest.sequence >= cursor.sequence &&
      (latest.sequence !== cursor.sequence || latest.digest === cursor.digest), 'Witness changed unexpectedly');
    if (latest.sequence !== cursor.sequence) failures = 0;
    cursor = latest;
    record('outage', cursor, { signal: failure, observations: ++failures });
    if (failures < failuresRequired) continue;
    const target = { epoch: 1, sequence: cursor.sequence, digest: cursor.digest };
    let promoted;
    try {
      promoted = await control('promote', target);
    } catch {
      // The response may have been lost after the authority committed. Only this exact fenced cursor is success.
      promoted = await control('status', {});
    }
    requireValue(promoted.owner === 'standby' && promoted.epoch === 2 && promoted.sequence === cursor.sequence &&
      promoted.digest === cursor.digest, 'Promotion did not commit the observed checkpoint');
    requireValue(await probe(standby, connect) === null, 'Promoted standby did not answer its signed challenge');
    record('promoted', promoted, { endpoint: standby.url });
    return promoted;
  }
  throw new Error('Recovery watch expired without promoting');
}

export async function monitorPlannedHandover(pins,keys,{signal,report=()=>{},wait=sleep,check=watchRecovery}={}){
  validatePins(pins);
  let failures=0;
  while(!signal?.aborted){
    try{
      const outcome=await check(pins,keys,{plannedOnly:true});
      report(outcome);
      if(outcome.state==='active'||outcome.state==='promoted')return outcome;
      failures=0;
    }catch{
      failures=Math.min(4,failures+1);
      report({state:'deferred',failures});
    }
    await wait(60000*2**failures,undefined,{signal});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    requireValue([3,4].includes(process.argv.length), 'Usage: node deployment/recovery/promote.mjs <public-pins.json> [local-retired-drill.json]');
    const pins = await readPins(process.argv[2]);
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      requireValue(size <= 4096, 'Credential input exceeds size limit');
      chunks.push(chunk);
    }
    let keys;
    try { keys = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error('Invalid credential input'); }
    if(process.argv[3]==='--planned-watch'){
      await monitorPlannedHandover(pins,keys,{report:event=>console.log(JSON.stringify(event))});
    }else{
    const retiredDrill = process.argv[3] ? await readPins(process.argv[3]) : undefined;
    await watchRecovery(pins, keys, { retiredDrill, report: event => console.log(JSON.stringify(event)) });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
