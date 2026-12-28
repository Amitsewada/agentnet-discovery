import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const out = new URL('dist/recovery/', root);
await mkdir(new URL('migrations/', out), { recursive: true });
await build({ entryPoints: [fileURLToPath(new URL('worker.mjs', import.meta.url))],
  outfile: fileURLToPath(new URL('backend/index.js', out)), bundle: true, format: 'esm', target: 'es2023' });
const journal = JSON.parse(await readFile(new URL('drizzle/meta/_journal.json', root), 'utf8'));
for (const { tag } of journal.entries) {
  await copyFile(new URL('drizzle/' + tag + '.sql', root), new URL('migrations/' + tag + '.sql', out));
}
await writeFile(new URL('w7s.json', out), JSON.stringify({
  bindings: { d1: [{ binding: 'DB', migrations: 'migrations', jurisdiction: 'eu' }] },
}));
