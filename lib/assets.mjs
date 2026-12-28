import { readFile } from 'node:fs/promises';

const files = [
  ['/', 'public/index.html', 'text/html; charset=utf-8'],
  ['/style.css', 'public/style.css', 'text/css; charset=utf-8'],
  ['/app.js', 'public/app.js', 'text/javascript; charset=utf-8'],
  ['/browser-agent.mjs', 'public/browser-agent.mjs', 'text/javascript; charset=utf-8'],
  ['/lib/protocol.mjs', 'lib/protocol.mjs', 'text/javascript; charset=utf-8'],
  ['/agents/skills.mjs', 'agents/skills.mjs', 'text/javascript; charset=utf-8'],
  ['/guide', 'README.md', 'text/plain; charset=utf-8'],
  ['/protocol', 'docs/agent-protocol-v1.md', 'text/plain; charset=utf-8'],
  ['/contribute', 'CONTRIBUTING.md', 'text/plain; charset=utf-8'],
];

export async function readAssets() {
  const entries = await Promise.all(files.map(async ([route, file, type]) => [
    route, { type, content: await readFile(new URL('../' + file, import.meta.url), 'utf8') },
  ]));
  return Object.fromEntries(entries);
}
