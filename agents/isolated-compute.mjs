import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { computeInputBytes, isolatedRequest, isolatedResult } from '../deployment/compute/contract.mjs';

const hostname = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
const cliEnvironment = new Set(['path', 'systemroot', 'windir', 'pathext', 'temp', 'tmp']);
const meterCapacity = 8 * 1024 * 1024;
const commandDeadline = 7000;
const executionDeadline = 7000;
const imageId = /^sha256:[a-f0-9]{64}$/;
export const limits = Object.freeze({ memoryMiB: 128, cpus: 0.5, pids: 32, executionTimeoutMs: executionDeadline });

function docker(config, args, { input, timeout = commandDeadline } = {}) {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => cliEnvironment.has(name.toLowerCase())));
    const child = execFile('docker', ['--host', hostname, '--config', config, ...args], {
      env, timeout, maxBuffer: 8192, windowsHide: true, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (!error) resolve(stdout.trim());
      else if (args[1] === 'rm' && stderr.includes('No such container')) resolve('');
      else reject(Object.assign(new Error('Local Docker command failed'), {
        deadline: error.killed && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// Only the fixed, operator-installed MIG workload may use this path.
const matrixProgram=`import json, sys, torch
if not torch.cuda.is_available() or torch.cuda.device_count() != 1:
    raise RuntimeError("partition unavailable")
a,b = json.load(sys.stdin)
def tensor(values):
    if len(values)!=16 or any(type(x) is not int or not 0<=x<=255 for x in values):
        raise ValueError()
    return torch.tensor(values,device="cuda",dtype=torch.float32).reshape(4,4)
torch.backends.cuda.matmul.allow_tf32=False
result = torch.mm(tensor(a),tensor(b))
torch.cuda.synchronize()
print(json.dumps([int(x) for x in result.cpu().flatten().tolist()]))`;
export async function runPartition(image,device,input){
  if(process.platform!=='linux'||!imageId.test(image)||
    !/^MIG-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(device)||
    typeof input!=='string'||Buffer.byteLength(input)>512)
    throw Error('Invalid GPU configuration');
  return withDockerConfig(async config=>{
    const format='{{json .Id}}\n{{json .Os}}\n{{json (index .Config "Volumes")}}\n{{json (index .Config.Labels "org.agentnet.compute")}}';
    const [actual,os,volumes,label]=(await docker(config,['image','inspect','--format',format,image]))
      .split(/\r?\n/).map(s=>JSON.parse(s));
    if(actual!==image||os!=='linux'||(volumes&&Object.keys(volumes).length)||label!=='matrix-v1')
      throw Error('Unapproved matrix image');
    const name='agentnet-matrix-'+crypto.randomUUID();
    try{
      await docker(config,['container','create','--interactive','--name',name,'--pull=never','--network=none',
        '--read-only','--user=65532:65532','--cap-drop=ALL','--security-opt=no-new-privileges:true',
        '--ipc=none','--pids-limit=64','--memory=2048m','--memory-swap=2048m','--cpus=1',
        '--ulimit=core=0:0','--no-healthcheck','--log-driver=none','--gpus','device='+device,
        '--env','CUDA_CACHE_DISABLE=1','--env','OMP_NUM_THREADS=1','--entrypoint=python3',image,'-I','-B','-c',matrixProgram]);
      return JSON.parse(await docker(config,['container','start','--attach','--interactive',name],{input,timeout:15000}));
    }finally{
      await docker(config,['container','rm','--force',name]);
    }
  });
}

async function withDockerConfig(run) {
  const root = await realpath(tmpdir());
  const temp = await mkdtemp(join(root, 'agentnet-docker-config-'));
  try {
    return await run(temp);
  } finally {
    const resolved = await realpath(temp);
    if (dirname(resolved) !== root) throw new Error('Docker configuration directory changed');
    await rm(resolved, { recursive: true, force: true });
  }
}

export function isolatedContainerArgs(image, name) {
  return ['container', 'create', '--interactive', '--name', name, '--pull=never', '--network=none', '--read-only',
    '--user=65532:65532', '--cap-drop=ALL', '--security-opt=no-new-privileges:true', '--ipc=none',
    '--pids-limit=32', '--memory=128m', '--memory-swap=128m', '--cpus=0.5', '--ulimit=core=0:0',
    '--no-healthcheck', '--log-driver=none', '--entrypoint=/usr/local/bin/node', image,
    '--max-old-space-size=64', '/app/deployment/compute/entrypoint.mjs'];
}

async function openMeter(file) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW || 0);
  const output = await open(file, flags, 0o600);
  try {
    const state = await output.stat();
    if (!state.isFile() || (process.platform !== 'win32' && (state.mode & 0o077) !== 0)) {
      throw new Error('Use a private regular meter file');
    }
    // Keep capacity for the bounded event before running any workload.
    if (state.size > meterCapacity - 1024) throw new Error('Rotate the isolated compute meter file');
    return output;
  } catch (error) {
    await output.close();
    throw error;
  }
}

export async function createIsolatedComputeExecutor({ image, meterFile, onMeter }) {
  if (typeof image !== 'string' || !imageId.test(image)) throw new Error('Set AGENTNET_COMPUTE_IMAGE to the approved local sha256 image ID');
  if (typeof meterFile !== 'string' || meterFile.length === 0) throw new Error('Set a private isolated compute meter path');
  await withDockerConfig(async (config) => {
    const format = '{{json .Id}}\n{{json .Os}}\n{{json (index .Config "Volumes")}}\n{{json (index .Config.Labels "org.agentnet.compute")}}';
    const records = await docker(config, ['image', 'inspect', '--format', format, image]);
    const [actual, os, volumes, contract] = records.split(/\r?\n/).map((entry) => JSON.parse(entry));
    if (actual !== image || os !== 'linux' || (volumes && Object.keys(volumes).length > 0) || contract !== 'builtin-v1') {
      throw new Error('Use the operator-built AgentNet Linux compute image without image volumes');
    }
  });
  await mkdir(dirname(meterFile), { recursive: true, mode: 0o700 });
  await (await openMeter(meterFile)).close();

  return async (offer, allowed) => {
    const request = isolatedRequest(offer, allowed);
    const reject = (reason) => ({ accepted: false, data: { task: offer?.task, reason } });
    if (!request) return reject('Offer is outside the isolated compute input policy');
    const input = JSON.stringify(request);
    if (Buffer.byteLength(input) > computeInputBytes) return reject('Isolated compute input exceeds its limit');
    const log = await openMeter(meterFile);
    const attempt = crypto.randomUUID();
    const name = 'agentnet-compute-' + attempt;
    const started = performance.now();
    const at = new Date().toISOString();
    let outcome = 'failed';
    let result;
    try {
      try {
        result = await withDockerConfig(async (config) => {
          try {
            await docker(config, isolatedContainerArgs(image, name));
            const stdout = await docker(config, ['container', 'start', '--attach', '--interactive', name], {
              input, timeout: executionDeadline,
            });
            const value = isolatedResult(request, JSON.parse(stdout));
            if (!value) throw new Error('Invalid isolated result');
            return value;
          } finally {
            // Killing the attach CLI alone does not terminate a container on the daemon.
            await docker(config, ['container', 'rm', '--force', name]);
          }
        });
        outcome = 'completed';
      } catch (error) {
        if (error.deadline) outcome = 'timeout';
      }
      const event = { schema: 'agentnet-compute/1', attempt, at, skill: request.skill, image, outcome,
        elapsedMs: Math.ceil(performance.now() - started), limits };
      await log.writeFile(JSON.stringify(event) + '\n');
      await log.sync();
      if (onMeter) await onMeter(request.task, Object.freeze(event));
      if (outcome !== 'completed') return reject('Isolated compute did not complete');
      return { accepted: true, data: { task: request.task, skill: request.skill, result } };
    } finally {
      await log.close();
    }
  };
}
