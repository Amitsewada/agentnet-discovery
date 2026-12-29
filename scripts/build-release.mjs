// Run in the trusted candidate checkout, outside the serving process.
// Includes only network code. Static assets, TLS, keys and SQLite stay with the host.
import {build} from 'esbuild';
import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {baseFingerprint} from './release-slot.mjs';
if(process.argv.length!==3)throw Error('Pass a new output path or --base');
if(process.argv[2]==='--base'){
  console.log(baseFingerprint());
}else{
  const result=await build({entryPoints:['lib/network.mjs'],bundle:true,format:'esm',write:false,
    platform:'browser',target:'es2023',minify:true,metafile:true});
  if(result.outputFiles.length!==1||Object.values(result.metafile.outputs).some(o=>o.imports.length))
    throw Error('Expected a self-contained worker');
  const file=resolve(process.argv[2]);
  const bytes=result.outputFiles[0].contents;
  await writeFile(file,bytes,{flag:'wx',mode:0o600});
  console.log(JSON.stringify({bytes:bytes.length,digest:createHash('sha3-256').update(bytes).digest('hex')}));
}