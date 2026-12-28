// Isolate failures per configured seed. A retry is a new signed exchange on the
// ordinary maintenance tick, never a replay of a previous POST.
const key = p => JSON.stringify([p.node,p.pub,p.url,p.region]);

export function seedSchedule(state, pins) {
  const previous=state.seedHealth;
  const health=state.seedHealth=new Map(pins.map(pin=>{
    const id=key(pin);
    return [id, previous?.get(id) ?? {state:'pending', failures:0, recoveries:0, retryAt:0}];
  }));
  return async function check(pin, probe) {
    const row=health.get(key(pin));
    if (!row || Date.now()<row.retryAt) return;
    try {
      if (!await probe()) {
        row.state='restricted';
        row.retryAt=0;
        return;
      }
      if (row.failures) row.recoveries++;
      row.state='verified';
      row.lastVerified=Date.now();
      row.retryAt=0;
      row.failures=0;
      delete row.status;
    } catch (error) {
      const status=error?.status;
      row.failures=Math.min(16,row.failures+1);
      if(Number.isInteger(status)&&status>=400&&status<=599) row.status=status;
      else delete row.status;
      const refused=[401,403,404,410,451].includes(status);
      row.state=refused?'refused':'unavailable';
      // Never switch to an unapproved endpoint. Slow down on denials and overload.
      const delay=refused?300000:Math.max(status===429?60000:0,Math.min(120000,15000*2**(row.failures-1)));
      row.retryAt=Date.now()+delay;
    } finally {
      row.checkedAt=Date.now();
    }
  };
}

export function seedSummary(state,pins) {
  return pins.map((pin,index)=>({seed:pin.node??String(index+1),
    ...(state.seedHealth?.get(key(pin)) ?? {state:'pending'})}));
}
