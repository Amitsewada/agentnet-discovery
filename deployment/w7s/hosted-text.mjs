// Only a separate secret on the approved Alpha home enables this provider.
// No enrollment policy, guest endpoint, payment capability or source is added.
import {isKey} from '../../lib/protocol.mjs';
export function hostedTextSettings(env,home){
  if(!env.ALPHA_TEXT_PROVIDER)return env;
  const key=JSON.parse(env.ALPHA_TEXT_PROVIDER);
  if(!home||home.node!=='agentnet-w7s-alpha'||home.node!==env.NODE_ID||home.region!=='EU'||
    home.region!==env.NODE_REGION||env.MANAGED_IDENTITY||env.TASKS_LEGACY_OPEN==='1'||
    !isKey(key.pub)||!isKey(key.box)||key.pub===home.pub||key.signKey?.x!==key.pub||
    key.boxKey?.x!==key.box||key.signKey.crv!=='Ed25519'||key.boxKey.crv!=='X25519'||
    !isKey(key.signKey.d)||!isKey(key.boxKey.d))throw new Error('Incompatible managed text identity');
  return {...env,MANAGED_IDENTITY:env.ALPHA_TEXT_PROVIDER,MANAGED_TEXT_ONLY:'1',
    MANAGED_PUBLIC_TASKS:'1',ENABLE_GUEST_TASKS:'0',
    NODE_COMPUTE_DAILY:'6',AGENT_COMPUTE_DAILY:'2',COMPUTE_PROTECTED_AGENTS:'[]'};
}
