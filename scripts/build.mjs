import { build } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { readAssets } from '../lib/assets.mjs';

const assets = JSON.stringify(await readAssets());
await mkdir('dist/.openai', { recursive: true });
try {
  await copyFile('.openai/hosting.json', 'dist/.openai/hosting.json');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  await rm('dist/.openai/hosting.json', { force: true });
}
await build({
  stdin: { contents: `import { createNetwork } from './lib/network.mjs'; export default createNetwork(${assets});`, resolveDir: process.cwd() },
  bundle: true, format: 'esm', target: 'es2023', outfile: 'dist/server/index.js',
});
