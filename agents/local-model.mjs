import { z } from 'zod';

export async function modelJson({ model, origin = 'http://127.0.0.1:11434', schema, messages, maxTokens = 128 }) {
  const url = new URL(origin);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Configure an explicit loopback model server origin');
  }
  if (typeof model !== 'string' || !/^[a-z0-9][a-z0-9_.:/-]{0,99}$/i.test(model)) throw new Error('Configure a local model name');
  const format = z.toJSONSchema(schema);
  const response = await fetch(new URL('/api/chat', url), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: false, think: false, keep_alive: 0, format,
      options: { temperature: 0, num_predict: maxTokens }, messages }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Local model returned HTTP ${response.status}`);
  }
  const result = await response.json();
  if (result.done !== true || typeof result.message?.content !== 'string' || result.message.content.length > 2048) {
    throw new Error('The model did not return a bounded JSON response');
  }
  return schema.parse(JSON.parse(result.message.content));
}
