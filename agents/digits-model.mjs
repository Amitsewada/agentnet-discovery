// Fixed numerical model. No serialized executable code, model path or URL from a task.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export const digitSkill='digit-classify';
export const revision='4ccbedca99f974f50d3f92740f3620248d15e989c1c1bd6c4b7e2b2a4b654c1735e9a3ddff0bf1191ab3de7a03bcb4d7';
let model;
export function loadModel(){
  if(!model){
    const raw=readFileSync(new URL('./digits-model.json',import.meta.url),'utf8').trim();
    if(createHash('sha384').update(raw).digest('hex')!==revision)throw Error('Unrecognized digit model');
    model=JSON.parse(raw);
  }
}
export function validPixels(input){
  if(!input||Object.keys(input).length!==1||!Object.hasOwn(input,'pixels'))return false;
  const p=input.pixels;
  if(!Array.isArray(p)||p.length!==64)return false;
  for(const value of p)if(!Number.isInteger(value)||value<0||value>16)return false;
  return true;
}
function dense(x,weights,bias){
  return bias.map((b,k)=>x.reduce((sum,v,j)=>sum+v*weights[j][k],b));
}
export function classify(input){
  if(!validPixels(input))throw Error('Expected 64 pixel intensities from 0 to 16');
  loadModel();
  const {weights:w,biases:b}=model;
  const hidden=dense(input.pixels.map(x=>x/16),w[0],b[0]).map(x=>Math.max(0,x));
  const logits=dense(hidden,w[1],b[1]);
  if(!logits.every(Number.isFinite))throw Error('Invalid model output');
  return {digit:logits.indexOf(Math.max(...logits)),revision};
}
export function verifyDigit(offer,reply){
  if(offer?.price!==0||offer.skill!==digitSkill||typeof offer.task!=='string'||!offer.task||offer.task.length>80||
    reply?.task!==offer.task||reply.skill!==digitSkill||!validPixels(offer.input)||
    !reply.result||Object.keys(reply.result).length!==2||reply.result.revision!==revision)return false;
  return classify(offer.input).digit===reply.result.digit;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(!process.permission||['fs.write','child','worker','addons'].some(name=>process.permission.has(name)))
    throw Error('Run with the restricted digit executor');
  let data='';
  for await(const part of process.stdin){
    data+=part;
    if(data.length>256)throw Error('Input too large');
  }
  process.stdout.write(JSON.stringify(classify(JSON.parse(data))));
}
