// A separate logical node with a fixed public mount. No key, DB or policy inheritance.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {readAssets} from '../../lib/assets.mjs';
import {createNetwork} from '../../lib/network.mjs';
import {openDatabase} from '../../lib/sqlite.mjs';
import {loadNodePqAuth} from '../../lib/node-pq-auth.mjs';
import {peerTransport} from '../../lib/peer-transport.mjs';
import {signedSettings} from '../../lib/federation.mjs';
import {readStoredIdentity} from '../../agents/identity-backup.mjs';

const prefix='/orbit';
export async function orbitMount(dir,parent) {
  const read=async file=>JSON.parse(await readFile(join(dir,file),'utf8'));
  const {identity,managed,secret,peer,url}=await read('config.json');
  if (url!==new URL(parent).origin+prefix || new URL(parent).protocol!=='https:' ||
      peer.node!=='agentnet-vibe-delta' || peer.url!=='https://agentnet-delta.thevibehosting.com' ||
      peer.region!=='EU' || !peer.revocations || !peer.directory || secret?.length!==64 ||
      new Set([managed.pub,identity.pub,peer.pub]).size!==3) throw new Error('Orbit configuration mismatch');
  const env={NODE_ID:'agentnet-orbit',NODE_REGION:'EU',PUBLIC_NODE_URL:url,
    NODE_IDENTITY:JSON.stringify(readStoredIdentity(identity)),
    MANAGED_IDENTITY:JSON.stringify(readStoredIdentity(managed)),
    RATE_LIMIT_SECRET:secret,OPEN_ENROLLMENT:'1',MANAGED_PUBLIC_TASKS:'1',ENABLE_MARKET:'1',
    ENABLE_LEGACY_FEDERATION:'0',ENABLE_AGENT_WEBSOCKET:'0',
    NODE_DISCOVERY_REGIONS:'["EU"]',NODE_DISCOVERY_HOSTS:JSON.stringify([new URL(parent).hostname,new URL(peer.url).hostname]),
    NODE_TRUSTED_NODES:JSON.stringify([peer]),NODE_PQ_SIGNER_FILE:join(dir,'pq.json'),
    NODE_PQ_FEDERATION_PINS_FILE:join(dir,'pins.json')};
  env.NODE_PQ_AUTH=await loadNodePqAuth(env);
  if(!env.NODE_PQ_AUTH?.lookup(peer.node,peer.pub)) throw new Error('Missing peer signing pin');
  signedSettings(env);
  const assets=await readAssets();
  assets['/'].content=assets['/'].content.replaceAll('href="/','href="/orbit/').replaceAll('src="/','src="/orbit/')
    .replace('<footer>', '<footer><span>Orbit · EU · hosted alongside Charlie</span>');
  assets['/app.js'].content=assets['/app.js'].content.replaceAll("fetch('/","fetch('/orbit/").replaceAll("import('/","import('/orbit/")
    .replace('new BrowserAgent(location.origin,',"new BrowserAgent(location.origin + '/orbit',")
    .replace('new BrowserAgent(demoForm.dataset.origin,',"new BrowserAgent(location.origin + '/orbit',");
  assets['/browser-agent.mjs'].content=assets['/browser-agent.mjs'].content.replaceAll("from '../","from './")
    .replace('new URL(path, this.origin)','this.origin + path');
  const app=createNetwork(assets,peerTransport());
  env.DB=openDatabase(join(dir,'state.sqlite'));
  const dispatch=async(request,context={})=>{
    const u=new URL(request.url);
    if (u.pathname!==prefix && !u.pathname.startsWith(prefix+'/')) return null;
    const path=u.pathname.slice(prefix.length)||'/';
    if (path.startsWith('//') || path.startsWith('/internal/') || path==='/api/operator' || path==='/api/market-resolution')
      return new Response(null,{status:404});
    u.pathname=path;
    return app.fetch(new Request(u,request),env,{remoteAddress:context.remoteAddress,agentSockets:false});
  };
  dispatch.close=()=>env.DB.close();
  return dispatch;
}
