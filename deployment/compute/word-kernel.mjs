// Fixed WebAssembly word counter. No caller-supplied bytecode, imports, WASI,
// start function or growable memory. Page 0 is a whitespace table, page 1 is input.
// The only loop advances one code point, bounded by the validated input length.
import {parentPort,workerData} from 'node:worker_threads';
const section=(id,payload)=>[id,payload.length,...payload];
const get=i=>[0x20,i],set=i=>[0x21,i];
const count=[
  1,4,0x7f, // locals i=1, cp=2, previousWord=3, words=4. Parameter n=0.
  0x02,0x40,0x03,0x40, // block, loop
    ...get(1),...get(0),0x4f,0x0d,1, // break if i >= n
    ...get(1),0x41,2,0x74,0x28,2,0x80,0x80,4,...set(2), // cp = load32(65536 + 4*i)
    ...get(2),0x41,0x80,0x80,4,0x49, // cp < 65536
    0x04,0x7f,...get(2),0x2d,0,0,0x45, // not whitespace
    0x05,0x41,1,0x0b,...set(2), // supplementary code points are non-whitespace
    ...get(4),...get(2),...get(3),0x45,0x71,0x6a,...set(4), // words += word & !previous
    ...get(2),...set(3),
    ...get(1),0x41,1,0x6a,...set(1),0x0c,0,
  0x0b,0x0b,...get(4),0x0b
];
const module=new WebAssembly.Module(Uint8Array.from([
  0,97,115,109,1,0,0,0,
  ...section(1,[1,0x60,1,0x7f,1,0x7f]), // (i32) -> i32
  ...section(3,[1,0]),
  ...section(5,[1,1,2,2]), // min = max = two 64 KiB pages
  ...section(7,[2,1,109,2,0,1,102,0,0]), // memory m, function f
  ...section(10,[1,count.length,...count])
]));
if(WebAssembly.Module.imports(module).length)throw new Error('Unexpected external interface');
if(!parentPort||typeof workerData!=='string'||workerData.length>4000)throw new Error('Invalid text');
const {m,f}=new WebAssembly.Instance(module).exports;
const table=new Uint8Array(m.buffer,0,65536);
for(const cp of [9,10,11,12,13,32,160,0x1680,0x2028,0x2029,0x202f,0x205f,0x3000,0xfeff])table[cp]=1;
table.fill(1,0x2000,0x200b);
const input=new DataView(m.buffer,65536);
let n=0;
for(const char of workerData)input.setUint32(4*n++,char.codePointAt(0),true);
parentPort.postMessage({result:{words:f(n),characters:n},linearBytes:m.buffer.byteLength});
