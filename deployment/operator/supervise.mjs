import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {open,lstat,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

// Refuse to reinitialize a missing database or adopt replacement operator files.
// A backup promotion or deliberate configuration change needs a fresh start.
export async function stateStamp(root) {
  const dir=resolve(root);
  if(await realpath(dir)!==dir) throw Error('Unexpected state path');
  const hash=createHash('sha384');
  for(const file of ['operator.json','public-pin.json','home.sqlite']){
    const path=join(dir,file);
    const before=await lstat(path,{bigint:true});
    if(!before.isFile() || before.nlink!==1n) throw Error('Unexpected operator state file');
    const handle=await open(path,'r');
    try{
      const info=await handle.stat({bigint:true});
      if(info.ino!==before.ino || info.dev!==before.dev || info.size===0n)
        throw Error('Missing or changed state');
      hash.update([file,info.dev,info.ino,info.birthtimeNs].join('/'));
      if(file==='home.sqlite'){
        const header=Buffer.alloc(16);
        await handle.read(header,0,16,0);
        if(header.toString()!=='SQLite format 3\0') throw Error('Invalid database header');
      }else{
        if(info.size>65536n || (file==='operator.json' && process.platform!=='win32' && (info.mode&0o077n)))
          throw Error('Check operator configuration');
        hash.update(await handle.readFile());
      }
    } finally {await handle.close();}
  }
  return hash.digest('hex');
}

export async function supervise({stamp,launch,signal,delay=sleep,now=Date.now,report=()=>{}}){
  const expected=await stamp();
  let failures=0;
  while(!signal.aborted){
    if(await stamp()!==expected)throw Error('Operator state changed. Automatic recovery stopped');
    if(signal.aborted)return;
    const began=now();
    const child=launch();
    const stop=()=>{ if(child.exitCode===null && child.signalCode===null) child.kill('SIGTERM'); };
    signal.addEventListener('abort',stop,{once:true});
    let exit;
    try {
      exit=await new Promise((resolve,reject)=>{
        child.once('error',reject);
        child.once('exit',(code,reason)=>resolve({code,reason}));
      });
    } finally {signal.removeEventListener('abort',stop);}
    if(signal.aborted || exit.code===0 || ['SIGINT','SIGTERM'].includes(exit.reason))return;
    if(now()-began>=300000)failures=0;
    if(++failures>5)throw Error('Repeated operator failures. Automatic recovery stopped');
    const waitMs=1000*2**(failures-1);
    report({event:'operator.restart',attempt:failures,waitMs});
    try { await delay(waitMs,undefined,{signal}); }
    catch(e){if(!signal.aborted)throw e;}
  }
}

export async function superviseOperator(directory){
  const controller=new AbortController();
  const stop=()=>controller.abort();
  for(const name of ['SIGTERM','SIGINT'])process.once(name,stop);
  try {
    return await supervise({
      signal:controller.signal,stamp:()=>stateStamp(directory),
      launch:()=>spawn(process.execPath,['--no-lazy','--no-flush-bytecode',process.argv[1],'start',resolve(directory)],
        {stdio:'inherit',windowsHide:true}),
      report:event=>console.error(JSON.stringify(event))
    });
  } finally {
    for (const name of ['SIGTERM','SIGINT']) process.off(name,stop);
  }
}
