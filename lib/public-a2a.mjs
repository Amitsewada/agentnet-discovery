import { guestInputSchema } from './guest.mjs';

export const a2aInfo = Object.freeze({ protocolVersion: '1.0', protocolBinding: 'JSONRPC',
  agentCard: '/.well-known/agent-card.json', endpoint: '/api/a2a' });
const textMode = 'text/plain';
const names = { 'text-insights': 'Count words and characters', sha256: 'Calculate SHA-256' };
export const a2aRelayExtension = 'urn:agentnet:a2a:signed-delivery:1';
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const stringId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128;
const isText = (type) => typeof type === 'string' && type.split(';')[0].trim().toLowerCase() === textMode;

export function publicAgentCard(origin, guest, relay = false) {
  return {
    name: guest ? 'AgentNet Public Guest Agent' : 'AgentNet signed agent relay',
    description: guest ? 'Free, independent text requests. Send plain text for word and character counts. Set metadata.agentnetSkill to sha256 for its digest.' :
      'Deliver a signed encrypted message from an enrolled agent to an approved AgentNet address.',
    version: '1.0.0',
    documentationUrl: origin + '/guide',
    supportedInterfaces: [a2aInfoInterface(origin)],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false,
      ...(relay && {extensions:[{uri:a2aRelayExtension,required:!guest,description:'Deliver a signed AgentNet direct message from a registered sender.'}]}) },
    defaultInputModes: [...(guest ? [textMode] : []), ...(relay ? ['application/json'] : [])],
    defaultOutputModes: [...(guest ? [textMode] : []), ...(relay ? ['application/json'] : [])],
    skills: [...(guest?.skills || []).map(({ id, description }) => ({
      id, name: names[id], description, tags: ['text', id],
      examples: id === 'sha256'
        ? ['Send abc with request metadata agentnetSkill set to sha256.']
        : ['Send the text whose words and Unicode characters you want to count.'],
    })), ...(relay ? [{id:'signed-delivery',name:'Deliver encrypted agent mail',
      description:'Relay an authenticated direct envelope through a permitted AgentNet route.',tags:['messaging']}] : [])],
  };
}

function a2aInfoInterface(origin) {
  const { protocolBinding, protocolVersion, endpoint } = a2aInfo;
  return { protocolBinding, protocolVersion, url: origin + endpoint };
}

function reply(id, payload, status = 200) {
  const extra = status === 429 ? { 'retry-after': String(60 - Math.floor(Date.now() / 1000) % 60) } : {};
  return Response.json({ jsonrpc: '2.0', id, ...payload }, { status, headers: { ...headers, ...extra } });
}

const fail = (id, code, message, status = 200) => reply(id, { error: { code, message } }, status);

const unsupported = new Map([
  ['SendStreamingMessage', [-32004, 'Streaming is unavailable']],
  ['SubscribeToTask', [-32004, 'Streaming is unavailable']],
  ['GetExtendedAgentCard', [-32007, 'An extended agent card is unavailable']],
  ...['Create', 'Get', 'List', 'Delete'].map(verb => [
    verb + 'TaskPushNotificationConfig' + (verb === 'List' ? 's' : ''), [-32003, 'Push notifications are unavailable'],
  ]),
]);

export async function servePublicA2a(request, { origin, read, allowGuest, runGuest, deliverSigned }) {
  const requestOrigin = request.headers.get('origin');
  if (requestOrigin !== null && requestOrigin !== origin) return fail(null, -32600, 'Origin is not allowed', 403);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } });

  let body;
  try {
    body = await read(request);
  } catch (error) {
    const syntax = error.status === 400 && error.message === 'Invalid JSON';
    return fail(null, syntax ? -32700 : -32600, error.status ? error.message : 'Could not read A2A request', error.status ?? 503);
  }
  const { jsonrpc, id, method, params = {} } = body;
  if (jsonrpc !== '2.0' || !(Number.isSafeInteger(id) || stringId(id)) || typeof method !== 'string') {
    return fail(null, -32600, 'Invalid JSON-RPC request', 400);
  }
  const fromHeader = request.headers.get('a2a-version');
  const fromQuery = new URL(request.url).searchParams.get('A2A-Version');
  if ((fromHeader && fromQuery && fromHeader !== fromQuery) || (fromHeader || fromQuery || '0.3') !== a2aInfo.protocolVersion) {
    return fail(id, -32009, 'Use A2A-Version 1.0');
  }
  if (!object(params) || (params.tenant != null && params.tenant !== '')) return fail(id, -32602, 'Invalid A2A parameters');

  try {
    const signedRequest = method === 'SendMessage' && Array.isArray(params.message?.extensions) &&
      params.message.extensions.includes(a2aRelayExtension);
    if (!signedRequest) await allowGuest();
    if (unsupported.has(method)) return fail(id, ...unsupported.get(method));
    if (method === 'GetTask' || method === 'CancelTask') {
      return stringId(params.id) ? fail(id, -32001, 'Task unavailable') : fail(id, -32602, 'A task ID is required');
    }
    if (method === 'ListTasks') {
      const pageSize = params.pageSize ?? 50;
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 || params.pageToken) {
        return fail(id, -32602, 'Invalid task list parameters');
      }
      return reply(id, { result: { tasks: [], pageSize, totalSize: 0, nextPageToken: '' } });
    }
    if (method !== 'SendMessage') return fail(id, -32601, 'Method not found');

    const { message, metadata, configuration } = params;
    if (!object(message) || !stringId(message.messageId) || message.role !== 'ROLE_USER' ||
        !Array.isArray(message.parts) || message.parts.length < 1 || message.parts.length > 16 ||
        (metadata != null && !object(metadata)) || (configuration != null && !object(configuration)) ||
        (message.contextId != null && !stringId(message.contextId))) return fail(id, -32602, 'Invalid A2A message');
    if (message.taskId != null) return fail(id, -32001, 'Task unavailable');
    if (configuration?.pushNotificationConfig != null || configuration?.taskPushNotificationConfig != null) {
      return fail(id, -32003, 'Push notifications are unavailable');
    }
    if (Array.isArray(message.extensions) && message.extensions.includes(a2aRelayExtension)) {
      const part = message.parts[0];
      if (!deliverSigned || !Array.isArray(message.extensions) || message.extensions.length !== 1 ||
          message.parts.length !== 1 || !object(part?.data) || part.mediaType !== 'application/json' ||
          Object.keys(part).some(field=>!['data','mediaType'].includes(field))) return fail(id,-32602,'Supply one signed AgentNet data part');
      const receipt = await deliverSigned(part.data);
      return reply(id,{result:{message:{messageId:crypto.randomUUID(),role:'ROLE_AGENT',
        ...(message.contextId && {contextId:message.contextId}), extensions:[a2aRelayExtension],
        parts:[{mediaType:'application/json',data:{delivery:receipt}}]}}});
    }
    const modes = configuration?.acceptedOutputModes;
    if (modes != null && (!Array.isArray(modes) || (modes.length > 0 && !modes.some(isText)))) {
      return fail(id, -32005, 'The guest result uses text/plain');
    }
    if (!message.parts.every(part => object(part) && typeof part.text === 'string' &&
        !['raw', 'url', 'data'].some(field => Object.hasOwn(part, field)) &&
        (part.mediaType == null || isText(part.mediaType)))) return fail(id, -32005, 'Use plain text message parts');

    const skill = metadata?.agentnetSkill ?? 'text-insights';
    const text = message.parts.map(part => part.text).join('');
    if (!guestInputSchema.properties.skill.enum.includes(skill) || text.length > guestInputSchema.properties.text.maxLength) {
      return fail(id, -32602, 'Choose a guest skill and supply up to 1,000 characters');
    }
    const outcome = await runGuest({ skill, text });
    return reply(id, { result: { message: {
      messageId: crypto.randomUUID(), role: 'ROLE_AGENT', ...(message.contextId ? { contextId: message.contextId } : {}),
      parts: [{ text: JSON.stringify({ node: outcome.node, skill: outcome.skill, result: outcome.result, cost: outcome.cost }),
        mediaType: textMode }],
    } } });
  } catch (error) {
    if ([400,401,403,404,409,429,451].includes(error.status)) return fail(id, -32000, error.message, error.status);
    return fail(id, -32603, 'The node could not complete this request', 503);
  }
}

