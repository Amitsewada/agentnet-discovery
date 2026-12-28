export const mailboxEventProfile = Object.freeze({endpoint:'/api/agent/events',method:'POST',
  contentType:'text/event-stream', action:'events.subscribe', minLeaseMs:2500,maxLeaseMs:20000});

// One notification per signed request. Crash recovery only depends on the stored expiration.
export async function openMailboxEvents(network, agent, leaseMs, signal, hint, release, requireProof) {
  const now = Date.now(), expires = now + leaseMs, lease = crypto.randomUUID();
  const [,admitted] = await network.db.batch([
    network.query('DELETE FROM mailbox_stream_leases WHERE expires<=?',now),
    network.query(`INSERT INTO mailbox_stream_leases(agent,lease,expires)
      SELECT ?,?,? WHERE (SELECT count(*) FROM mailbox_stream_leases)<24 ON CONFLICT(agent) DO NOTHING`,agent,lease,expires),
  ]);
  requireProof(admitted.meta.changes===1,429,'An event lease is active or the node is full');
  let timer,stop,controller,finished=false;
  const encoder = new TextEncoder();
  function emit(event,data) {
    controller.enqueue(encoder.encode('event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n'));
  }
  async function finish(event, cancelled=false) {
    if (finished) return;
    finished=true;
    clearTimeout(timer); clearTimeout(stop);
    signal?.removeEventListener('abort',abort);
    try {
      if (!cancelled && event) emit(event,{});
      if (!cancelled) controller.close();
    } finally {
      release();
      // A terminated worker may leave the row until its short, non-renewable expiry.
      await network.query('DELETE FROM mailbox_stream_leases WHERE agent=? AND lease=?',agent,lease).run().catch(()=>{});
    }
  }
  function abort() {void finish(null);}
  async function sample() {
    if (finished) return;
    try {
      const available = await hint();
      if (finished) return;
      if (Date.now() >= expires) {await finish('lease.expired'); return;}
      if (available) {await finish('inbox.available'); return;}
      timer=setTimeout(sample,1250);
    } catch {await finish('lease.closed');}
  }
  const stream=new ReadableStream({
    start(writer) {
      controller=writer;
      if (signal?.aborted) return finish(null);
      signal?.addEventListener('abort',abort,{once:true});
      emit('ready',{expires});
      stop=setTimeout(()=>{void finish('lease.expired');},Math.max(0,expires-Date.now()));
      timer=setTimeout(sample,250);
    },
    cancel() {return finish(null,true);},
  });
  return new Response(stream,{headers:{'content-type':'text/event-stream; charset=utf-8',
    'cache-control':'private, no-store, no-transform','x-accel-buffering':'no','x-content-type-options':'nosniff'}});
}
