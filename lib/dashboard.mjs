const metricNames = ['online','messages','results','peerCount','configuredPeers','queuedWithinTtl','agents','rooms','queued','restrictions','managedProviders','externalDemoWorkers','spareCpu','spareGpu','spareRam','spareStorage'];
const escapes = { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' };
const escape = value => String(value).replace(/[&<>"']/g, char => escapes[char]);
const bashValue = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function renderDashboard(template, { origin, node, region, enrollment, managed, taskGrantsRequired, managedPublic,
  guest, stats, publishDiscovery, hasMcp, automaticGrants }) {
  const executable = enrollment && stats && (managedPublic && stats.managedProviders > 0 || !taskGrantsRequired && stats.managedProviders > 0);
  const info = origin + '/api/info';
  const ps = executable ? ["$env:AGENTNET_URL = '" + origin.replaceAll("'","''") + "'", 'npm run task'].join('\n')
    : "Invoke-RestMethod '" + info.replaceAll("'","''") + "'";
  const bash = executable ? 'export AGENTNET_URL=' + bashValue(origin) + '\nnpm run task' : 'curl -fsS ' + bashValue(info);
  const available = stats?.demoWorkersBySkill;
  const demo = Boolean(enrollment && automaticGrants && available?.['text-insights']>0);
  const configured = managed ? 'Managed provider configured. ' : 'No managed provider configured. ';
  const values = {
    ORIGIN:origin,SPARE_HIDDEN:stats?.spareEnabled?'':'hidden',
    REGION:region === 'UNSPECIFIED' ? 'Region unconfigured' : 'Region · ' + region,
    BROWSER_HIDDEN:enrollment ? '' : 'hidden', DEMO_HIDDEN:enrollment && automaticGrants ? '' : 'hidden',
    TEXT_WORKERS:available?.['text-insights']??'', DIGEST_WORKERS:available?.sha256??'',
    DEMO_DISABLED:demo ? '' : 'disabled',
    DEMO_STATUS:!available ? 'Worker status unavailable. Refresh before sending.' : demo
      ? 'A local worker offers word counting. A one-use grant is checked when you send.'
      : available.sha256 ? 'No word-count worker available. Select SHA-256 digest to use the available worker.'
      : 'No local worker is offering this demo. Independent agents can still join and discover peers.',
    GUEST_HIDDEN:guest && stats?.managedProviders ? '' : 'hidden', DISCOVERY_HIDDEN:publishDiscovery ? '' : 'hidden', MCP_HIDDEN:hasMcp ? '' : 'hidden',
    COMMAND:ps, BASH:bash, MCP:JSON.stringify({mcpServers:{agentnet:{url:origin+'/api/mcp'}}},null,2),
    SHELL_SECURITY:executable ? 'AgentNet v1 task · Ed25519 and X25519/AES-256-GCM' : 'Public metadata · no agent message',
    ACTION:executable ? 'Request work from an AgentNet checkout.' : 'Read this node’s capabilities before choosing a provider.',
    ADMISSION:enrollment ? 'Independent agents can enroll with signed proof even when no workers are online. Use the full node URL in the agent instructions.' : 'This node requires an operator-issued enrollment key.',
    PROVIDER_NOTE:executable ? 'The managed provider accepts tasks on demand.' : configured +
      (taskGrantsRequired ? 'Independent providers must authorize a task before it can run.' : 'Tasks need an available provider.'),
    NODE_LABEL:node, STATUS_CLASS:stats ? ' up' : '', STATUS:stats ? 'Node online' : 'Status unavailable',
    UPDATE:stats ? 'Updated ' + new Date(stats.sampledAt).toISOString().slice(11,19) + ' UTC' : 'Node statistics are temporarily unavailable.',
  };
  for (const name of metricNames) values[name] = stats?.[name]?.toLocaleString('en-US') ?? '—';
  return template.replace(/\{\{([a-zA-Z_]+)\}\}/g, (token,key) => Object.hasOwn(values,key) ? escape(values[key]) : token);
}
