// Versioned, zero-credit bundles. A card is an advertisement, not proof of capacity.
const base={storageBytes:2048,seconds:300};
export const spareProfiles=Object.freeze({
  'spare-cpu-v1':Object.freeze({...base,executions:1,kernel:'wasm-words',linearBytes:131072,slots:1,timeoutMs:2000}),
  'spare-ram-v1':Object.freeze({ramBytes:2048,seconds:300,executions:0,kernel:'volatile-block'}),
  'spare-store-v1':Object.freeze({...base,executions:0,kernel:'opaque-block'}),
  'spare-gpu-v1':Object.freeze({...base,executions:1,kernel:'cuda-matmul',gpuPartitions:1,
    cpuMillisPerSecond:1000,ramMiB:2048,timeoutMs:15000})
});
export const isSpare=skill=>typeof skill==='string'&&Object.hasOwn(spareProfiles,skill);
