// The provider's executor can publish metadata or an encrypted partial result.
// A cancellation is cooperative. It cannot forcibly interrupt external inference.
export function taskControls(client,message,offer,recipient){
  const id=message.id,thread={thread_id:offer.task,reply_to:id};
  if(client.info.taskLifecycle?.version!==1 || message.senderCard.home!==client.node ||
      message.thread_id!==offer.task || id!==message.sender+'.'+offer.task || message.room!=null)
    throw new Error('Invalid tracked task');
  const timeline=()=>client.call('task.timeline',{id});
  const update=(kind,step,percent,reference)=>client.call('task.update',{
    id,kind,step,percent,reference,skill:offer.skill,price:offer.price});
  async function running(){
    const state=await timeline();
    if(state.state!=='running')throw new Error('Task is no longer running');
    return state.nextStep;
  }
  return {
    thread,
    async start(){await update('start',1,0);},
    async cancelled(){return (await timeline()).state==='cancelled';},
    async progress(percent){
      if(!Number.isInteger(percent)||percent<1||percent>99)throw new Error('Invalid progress');
      const state=await timeline();
      if(state.state!=='running')throw new Error('Task is no longer running');
      const last=state.updates.at(-1);
      if(last?.percent>=percent)return last;
      return update('progress',state.nextStep,percent);
    },
    async intermediate(percent,value){
      const step=await running();
      if(!Number.isInteger(percent)||percent<1||percent>99||step>63)throw new Error('Invalid intermediate progress');
      const partial=await client.prepare(recipient,'text',{task:offer.task,intermediate:value},null,null,null,thread);
      const receipt=await client.call('send',partial);
      if(receipt?.id!==partial.id||receipt.state!=='ready')throw new Error('Intermediate result not confirmed');
      return update('intermediate',step,percent,partial.id);
    }
  };
}
