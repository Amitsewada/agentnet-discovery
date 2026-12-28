// Only deployment configuration can override the public request URL. Proxy headers
// supplied by arbitrary clients must never control links, origin checks or MCP metadata.
export function publicBaseUrl(configured, requestUrl) {
  if (!configured) return new URL(requestUrl).origin;
  const url = new URL(configured);
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:') ||
      url.username || url.password || url.search || url.hash ||
      !/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?)?$/.test(url.pathname)) {
    throw new Error('PUBLIC_NODE_URL requires a public HTTPS base URL or loopback HTTP');
  }
  return url.origin + url.pathname.replace(/\/$/, '');
}
