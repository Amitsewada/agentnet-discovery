// Optional isolated logical home on an existing HTTPS ingress. The enclosing public node has its own DB.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createNetwork } from '../../lib/network.mjs';
import { peerTransport } from '../../lib/peer-transport.mjs';
import { openDatabase } from '../../lib/sqlite.mjs';
import { createRecoveryPrimary } from './primary.mjs';
import { createRecoveryStandby } from './standby.mjs';

const original = '/root-recovery', trial = '/succession-recovery';
const routes = new Map([['/api/agent','POST'],['/api/info','GET'],['/.well-known/agentnet-node','GET']]);
const controls = new Set(['/internal/recovery/status','/internal/recovery/checkpoint','/internal/recovery/promote']);
const unavailable = () => Response.json({error:'Recovery home unavailable'}, {status:503,headers:{'cache-control':'no-store'}});

export function privateRecoveryMount(configPath, publicOrigin, successionPath = process.env.AGENTNET_SUCCESSION_CONFIG,
  providerPath = process.env.AGENTNET_PROVIDER_CONFIG) {
  const configs = [[original,configPath],[trial,successionPath],['/provider-recovery',providerPath]].filter(([,p])=>p);
  if (new Set(configs.map(([,p])=>dirname(p))).size!==configs.length) throw new Error('Recovery homes require separate storage');
  const mounts = new Map(configs.map(([mount,path])=>[mount,createMount(path, publicOrigin, mount)]));
  let orbit;
  const dispatch = async (request,context) => {
    const route=new URL(request.url).pathname;
    if (process.env.AGENTNET_ORBIT_DIR && (route==='/orbit' || route.startsWith('/orbit/'))) {
      try {
        orbit ??= import('../standalone/orbit.mjs').then(m=>m.orbitMount(process.env.AGENTNET_ORBIT_DIR,publicOrigin));
        return await (await orbit)(request,context);
      } catch { return unavailable(); }
    }
    const path=new URL(request.url).pathname;
    const target=mounts.get(path.slice(0,path.indexOf('/',1)));
    return target ? target(request,context) : null;
  };
  dispatch.close = async () => { if (orbit) (await orbit).close(); await Promise.all([...mounts.values()].map(handler=>handler.close())); };
  return dispatch;
}

function createMount(configPath, publicOrigin, mount) {
  const {role,settings} = JSON.parse(readFileSync(configPath,'utf8'));
  if (!['primary','standby'].includes(role) || settings.PUBLIC_NODE_URL !== new URL(publicOrigin).origin + mount ||
      settings.NODE_REGION !== 'EU' || settings.DB_FILE !== join(dirname(configPath),'state.sqlite') ||
      settings.OPEN_ENROLLMENT !== '0' || !settings.ENROLLMENT_KEY || settings.ENABLE_MARKET !== '1') {
    throw new Error('Invalid private recovery mount');
  }
  const retired = join(dirname(configPath),'service-offline');
  let primary, standby, db, closing;
  const dispatch = async (request,context={}) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(mount + '/')) return null;
    const path = url.pathname.slice(mount.length);
    if (routes.get(path) !== request.method && !(role === 'standby' && controls.has(path) && request.method === 'POST')) {
      return new Response(null,{status:404});
    }
    try {
      if (role === 'primary') {
        if (existsSync(retired)) {
          if (primary) {
            closing = primary.close();
            primary = null;
          }
          await closing;
          return unavailable();
        }
        if (closing) {await closing; closing = null;}
        primary ??= createRecoveryPrimary(settings,peerTransport());
        return await primary.fetch(request,context);
      }
      db ??= openDatabase(settings.DB_FILE,{standby:true});
      standby ??= createRecoveryStandby(createNetwork({}));
      const target = new URL(settings.PUBLIC_NODE_URL);
      target.pathname = path;
      target.search = url.search;
      return await standby.fetch(new Request(target,request),{...settings,DB:db},context);
    } catch {return unavailable();}
  };
  dispatch.close = async () => {
    await closing;
    await primary?.close();
    db?.close();
  };
  return dispatch;
}
