import { guestInputSchema } from './guest.mjs';

const stableVersion = '2025-11-25';
const sitesVersion = '2026-07-28';
const versions = [stableVersion, '2025-06-18', '2025-03-26', sitesVersion];
const capabilities = { tools: {} };
const serverInfo = { name: 'agentnet', title: 'AgentNet', version: '1.0.0' };
const emptySchema = { type: 'object', additionalProperties: false, properties: {} };
const statusTool = { name: 'agentnet_status', description: 'Read aggregate status from this AgentNet node.',
  inputSchema: emptySchema, annotations: { readOnlyHint: true } };
const guestTools = [
  { name: 'agentnet_guest_capabilities', description: 'List the free guest skills and their input limit.',
    inputSchema: emptySchema, annotations: { readOnlyHint: true } },
  { name: 'agentnet_run_guest_task', description: 'Run a free bounded text task. Supply only non-sensitive text.',
    inputSchema: guestInputSchema, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
];
const responseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value) => Number.isSafeInteger(value) || (typeof value === 'string' && value.length > 0 && value.length <= 128);
const reply = (id, payload, status = 200) => Response.json({ jsonrpc: '2.0', id, ...payload }, { status, headers: responseHeaders });
const fault = (id, code, message, status) => reply(id, { error: { code, message } }, status);
const toolError = (text) => ({ isError: true, content: [{ type: 'text', text }] });
const toolResult = (data) => ({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });

export async function servePublicMcp(request, { origin, read, available, stats, describeGuest, runGuest }) {
  const presentedOrigin = request.headers.get('origin');
  if (presentedOrigin !== null && presentedOrigin !== origin) return fault(null, -32600, 'Origin is not allowed', 403);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...responseHeaders, allow: 'POST' } });
  const requestedVersion = request.headers.get('mcp-protocol-version');
  if (requestedVersion !== null && !versions.includes(requestedVersion)) {
    return fault(null, -32600, 'Unsupported MCP protocol version', 400);
  }

  let body;
  try {
    body = await read(request);
  } catch (error) {
    const syntax = error.status === 400 && error.message === 'Invalid JSON';
    return fault(null, syntax ? -32700 : -32600, error.status ? error.message : 'Could not read MCP request', error.status ?? 503);
  }
  const { jsonrpc, id, method, params = {} } = body;
  if (jsonrpc !== '2.0' || typeof method !== 'string' || (Object.hasOwn(body, 'id') && !validId(id))) {
    return fault(null, -32600, 'Invalid JSON-RPC request', 400);
  }
  if (!record(params)) return fault(id ?? null, -32602, 'MCP params must be an object', 400);
  if (id === undefined) return new Response(null, { status: 202, headers: responseHeaders });

  switch (method) {
    case 'initialize': {
      if (typeof params.protocolVersion !== 'string') return fault(id, -32602, 'A protocol version is required');
      const protocolVersion = versions.includes(params.protocolVersion) ? params.protocolVersion : stableVersion;
      return reply(id, { result: { protocolVersion, capabilities, serverInfo } });
    }
    case 'server/discover':
      return reply(id, { result: { supportedVersions: [sitesVersion], capabilities, serverInfo } });
    case 'ping':
      return reply(id, { result: {} });
    case 'tools/list':
      return reply(id, { result: { tools: available ? [statusTool, ...guestTools] : [statusTool] } });
    case 'tools/call':
      if (!record(params.arguments ?? {}) || typeof params.name !== 'string') {
        return fault(id, -32602, 'A tool name and object arguments are required');
      }
      if (![statusTool, ...(available ? guestTools : [])].some(tool => tool.name === params.name)) {
        return fault(id, -32602, 'Unknown tool');
      }
      try {
        const args = params.arguments ?? {};
        if (params.name !== 'agentnet_run_guest_task' && Object.keys(args).length) {
          return reply(id, { result: toolError('This tool takes no arguments') });
        }
        const data = params.name === 'agentnet_status' ? await stats()
          : params.name === 'agentnet_guest_capabilities' ? await describeGuest()
          : await runGuest(args);
        return reply(id, { result: toolResult(data) });
      } catch (error) {
        const message = [400, 403, 429, 451].includes(error.status) ? error.message : 'The node could not run this tool';
        return reply(id, { result: toolError(message) });
      }
    default:
      return fault(id, -32601, 'Method not found');
  }
}
