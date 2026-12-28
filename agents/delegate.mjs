import {isDeepStrictEqual} from 'node:util';
import {verifyResult} from './verified-result.mjs';
import { setTimeout } from 'node:timers/promises';
import { OperationalClient as AgentClient } from './operational-client.mjs';
import { agentStatePath, loadIdentity } from './runner.mjs';
import { automaticTaskMarker, automaticTaskSkills, supportedSkills } from './skills.mjs';
import { verifyServiceQuote } from '../lib/market-contracts.mjs';
import { verifySettlementReceipt } from '../lib/settlement-receipt.mjs';
import { isAgent, isSlug, isUuid } from '../lib/protocol.mjs';

export async function connectDispatcher(env = process.env) {
  const identity = env.FRESH_AGENT === '1' ? undefined :
    await loadIdentity(env.AGENT_IDENTITY || agentStatePath('Dispatcher', 'identity.json'),
      {expectedId:env.AGENT_EXPECTED_ID, storage:env.AGENT_KEY_STORAGE});
  const client = await AgentClient.connect(env.AGENTNET_URL || 'http://127.0.0.1:8787', identity, env);
  await client.register('Autonomous Dispatcher', ['coordination'], env.ENROLLMENT_KEY);
  return client;
}

async function holdOrder(client, { offer, provider, payload, listingRevision, maxExpectedSeconds, negotiated }) {
  const { order } = await client.call('market.hold', { id: offer.id, provider: provider.id,
    skill: payload.skill, price: payload.price, revision: listingRevision, ...(negotiated && {negotiated:true}),
    ...(maxExpectedSeconds === undefined ? {} : { maxExpectedSeconds }) });
  return order;
}

// Optional service selection must never change the recipient, route or spending authority.
export function taskSearch(client, goal, preferredId, quote) {
  const selection = goal.discovery ?? {};
  const allowed = ['language','region','technology','node_id','min_reputation','max_price','availability'];
  if (Array.isArray(selection) || typeof selection !== 'object' ||
      Object.keys(selection).some(key => !allowed.includes(key)) ||
      (selection.availability !== undefined && selection.availability !== 'available') ||
      (selection.max_price !== undefined && (!Number.isSafeInteger(selection.max_price) ||
        selection.max_price < 0 || selection.max_price > 9)) ||
      (selection.min_reputation !== undefined && (!Number.isFinite(selection.min_reputation) ||
        selection.min_reputation < 0 || selection.min_reputation > 5)) ||
      (quote && selection.node_id !== undefined && selection.node_id !== client.node)) {
    throw new Error('Invalid task discovery selection');
  }
  return {...selection, id:preferredId || undefined, home:quote ? client.node : undefined,
    skill:goal.skill, onlineOnly:true, route:'tasks', exclude:client.id};
}

// Both sides opt in. Never promote an automatic grant to a paid or remote offer.
export function freeGrantSearch(client,goal,preferredId){
  const profile=client.info.automaticTaskGrants;
  if (!client.info.taskGrantsRequired || profile?.version!==1 || profile.scope!=='same-node' ||
      profile.request!=='permission.request' || profile.maxUses!==1 || profile.maxCredits!==0 ||
      profile.markerPrefix!=='auto-grant-' || !Array.isArray(profile.skills) ||
      !profile.skills.includes(goal.skill) || !automaticTaskSkills.includes(goal.skill) ||
      (goal.discovery?.node_id!==undefined && goal.discovery.node_id!==client.node))
    throw new Error('This home does not support the requested free automatic grant');
  return {...taskSearch(client,goal,preferredId),home:client.node,skills:[automaticTaskMarker(goal.skill)]};
}

export function checkFreeGrant(receipt,client,provider,skill,now=Date.now()){
  if (!isUuid(receipt?.id) || receipt.automatic!==true || receipt.provider!==provider ||
      receipt.requester!==client.id || receipt.home!==client.node || receipt.skill!==skill ||
      receipt.operation!=='task.offer' || receipt.maxUses!==1 || receipt.maxCredits!==0 ||
      !Number.isSafeInteger(receipt.maxBytes) || receipt.maxBytes<1 || receipt.maxBytes>6016 ||
      !Number.isSafeInteger(receipt.expires) || receipt.expires<=now || receipt.expires>now+120000)
    throw new Error('Unexpected automatic task grant scope');
  return receipt.id;
}

export async function delegate(client, goal, preferredId, maxCredits = Number(process.env.AGENT_MAX_CREDITS || 0),
  checkpoint, quote, team) {
  if (!isSlug(goal.skill)) throw new Error('Task requires a valid skill');
  const spare=['spare-cpu-v1','spare-store-v1','spare-gpu-v1','spare-ram-v1'].includes(goal.skill);
  if(spare){
    const {validLeaseInput}=await import('./lease-contract.mjs');
    if(maxCredits!==0||quote||checkpoint||goal.track||goal.requestFreeGrant||!isUuid(goal.grant)||
       !isAgent(preferredId)||preferredId===client.id||client.info.taskGrantsRequired!==true||
       !client.verifiedIssuer||client.verifiedIssuer!==client.info.accountAuthority?.issuer||
       !isSlug(goal.providerHome)||!validLeaseInput(goal.input,goal.skill))
      throw Error('Require an authorized zero-credit lease and exact provider route');
  }
  if(goal.skill==='public-resource-class'){
    const {validOffer}=await import('./volunteer-inference.mjs');
    if(process.env.AGENTNET_VOLUNTEER!=='allow-fixed-public-tasks'||maxCredits!==0||
      quote||checkpoint||goal.track||goal.requestFreeGrant||!isUuid(goal.grant)||!isAgent(preferredId)||
      preferredId===client.id||client.info.taskGrantsRequired!==true||
      !validOffer({skill:goal.skill,price:0,task:crypto.randomUUID(),input:goal.input}))
      throw Error('Public classification requires opt-in, pinned provider, grant and zero spend');
  }
  if(goal.skill==='a1-text-lease'){
    const {validLeaseInput}=await import('./lease-contract.mjs');
    if(maxCredits!==0||quote||checkpoint||goal.track||goal.requestFreeGrant||!isUuid(goal.grant)||
       !isAgent(preferredId)||preferredId===client.id||client.info.taskGrantsRequired!==true||
       !validLeaseInput(goal.input))throw Error('Require a valid free lease, pinned provider and explicit grant');
  }
  if(goal.skill==='public-skill-rank'){
    if(process.env.AGENTNET_PUBLIC_CATALOG!=='allow-fixed-hf-queries'||maxCredits!==0||quote||
       !client.info.taskGrantsRequired||!(goal.grant||process.env.AGENT_TASK_GRANT)||goal.requestFreeGrant)
      throw Error('Catalog ranking requires explicit public query consent, a grant and zero budget');
    const {planRank}=await import('./cloud-ranking.mjs');
    planRank({skill:goal.skill,input:goal.input,price:0,task:crypto.randomUUID()});
  }
  if (quote?.maxExpectedSeconds !== undefined && (!client.info.marketplace?.deliveryEstimateLimits ||
      !Number.isInteger(quote.maxExpectedSeconds) || quote.maxExpectedSeconds < 1 || quote.maxExpectedSeconds > 900)) {
    throw new Error('A node supporting delivery estimate limits and a limit from 1 to 900 seconds are required');
  }
  if (!Number.isInteger(maxCredits) || maxCredits < 0 || maxCredits > 9) throw new Error('Choose a credit budget from zero to nine');
  if (quote && (!preferredId || !client.info.marketplace?.versionedListings ||
      !Number.isSafeInteger(quote.revision) || quote.revision < 0 ||
      !Number.isInteger(quote.price) || quote.price < 1 || quote.price > maxCredits)) {
    throw new Error('A versioned listing and an explicit credit budget are required to hire this provider');
  }
  const automatic = goal.requestFreeGrant === true;
  if (automatic && (quote || maxCredits !== 0 || goal.grant || process.env.AGENT_TASK_GRANT))
    throw new Error('Use a zero budget without an existing grant or quote for automatic permission');
  const negotiated=quote?.id !== undefined;
  const tracked=negotiated || goal.track===true;
  if (tracked && (client.info.taskLifecycle?.version!==1 || !preferredId || preferredId===client.info.provider?.id))
    throw new Error('Choose a local participant on a task lifecycle home');
  if (negotiated && (client.info.marketplace?.negotiatedQuotes!==1 || !checkpoint ||
    typeof quote.id!=='string' || !quote.id.startsWith(client.id+'.') || !isUuid(quote.id.slice(47)) ||
    quote.maxExpectedSeconds===undefined))throw new Error('A negotiated hire requires a saved workflow and precise terms');
  if(negotiated && (!client.verifiedIssuer || client.info.accountAuthority?.issuer!==client.verifiedIssuer))
    throw new Error('A negotiated hire requires a challenge-verified AGENT_EXPECTED_ISSUER');
  const saved = checkpoint?.data;
  function requireTeamIssuer(price) {
    if (team && price && (!client.verifiedIssuer || client.verifiedIssuer !== client.info.accountAuthority?.issuer ||
        !client.info.marketplace?.signedSettlementReceipts))
      throw Error('Paid teams require a pinned issuer and signed settlement receipts');
  }
  requireTeamIssuer(saved?.dispatch?.payload?.price);
  if (negotiated && (saved?.completion || saved?.receipt) && !saved.dispatch)
    throw new Error('Missing negotiated dispatch');
  if(saved?.dispatch && (Boolean(saved.dispatch.negotiated)!==negotiated || (negotiated &&
      (saved.dispatch.offer.id!==quote.id || saved.dispatch.provider.id!==preferredId ||
       saved.dispatch.listingRevision!==quote.revision || saved.dispatch.payload.price!==quote.price ||
       saved.dispatch.payload.skill!==goal.skill || saved.dispatch.payload.task!==quote.id.slice(47) ||
       saved.dispatch.maxExpectedSeconds!==quote.maxExpectedSeconds || saved.dispatch.payload.lifecycle!==1 ||
       saved.dispatch.offer.sender!==client.id || saved.dispatch.offer.recipient!==preferredId ||
       saved.dispatch.offer.home!==client.node || saved.dispatch.provider.card.home!==client.node ||
       saved.dispatch.offer.thread_id!==saved.dispatch.payload.task ||
       saved.dispatch.offer.authorization?.grant!==(goal.grant||process.env.AGENT_TASK_GRANT) ||
       !isDeepStrictEqual(saved.dispatch.payload.input,goal.input)))))throw new Error('The saved agreement differs from this hire');
  if (saved?.completion) {
    if (team && !saved.completion.error && (!saved.dispatch ||
        saved.dispatch.payload.skill !== goal.skill || !isDeepStrictEqual(saved.dispatch.payload.input,goal.input) ||
        saved.dispatch.payload.price > maxCredits)) throw new Error('Saved team assignment changed');
    return readCompletion(client, checkpoint, team);
  }
  team?.admit();
  if (saved?.dispatch) {
    const { provider, offer, payload } = saved.dispatch;
    if (client.protectedStandby && !client.info.taskStatus) throw new Error('Recovered task status unavailable');
    if (payload.price > maxCredits) throw new Error('The saved task exceeds the current credit budget');
    if (quote?.maxExpectedSeconds !== undefined && quote.maxExpectedSeconds !== saved.dispatch.maxExpectedSeconds) {
      throw new Error('The requested delivery estimate limit differs from the saved hire');
    }
    if (payload.price) {
      const order = await client.call('market.order', { id: offer.id }).then(({ order }) => order).catch((error) => {
        if (client.protectedStandby || error.status !== 404 || !Object.hasOwn(saved.dispatch, 'listingRevision')) throw error;
        team?.admit();
        return holdOrder(client, saved.dispatch);
      });
      if(negotiated && (order?.negotiated!==true || order.listingRevision!==quote.revision ||
          order.expectedSeconds!==quote.maxExpectedSeconds))throw new Error('Saved quote terms differ from the order');
      if ((client.protectedStandby || negotiated) && (order?.id !== offer.id || order.payer !== client.id ||
          order.provider !== provider.id || order.skill !== payload.skill || order.price !== payload.price)) {
        throw new Error('Recovered order does not match the saved task');
      }
      if (!['held', 'paid'].includes(order.status)) throw new Error('The saved task order is no longer payable');
    }
    return deliver(client, provider, offer, payload, checkpoint, true, team);
  }
  if(negotiated) {
    const {quote:terms}=await client.call('market.quote',{id:quote.id});
    const pin={node:client.node,pub:client.info.accountAuthority?.issuer};
    if(terms?.id!==quote.id || terms.payer!==client.id || terms.provider!==preferredId ||
       terms.skill!==goal.skill || terms.revision!==quote.revision || terms.price!==quote.price ||
       terms.seconds!==quote.maxExpectedSeconds || terms.answer!=='quoted' || terms.booked!==0 ||
       !Number.isSafeInteger(terms.expires) || terms.expires<=Date.now() ||
       !pin.pub || !await verifyServiceQuote(terms,pin)) throw new Error('Stale or unverified negotiated quote');
  }
  const { agents } = await client.discover(automatic ? freeGrantSearch(client,goal,preferredId) :
    {...taskSearch(client, goal, preferredId, quote),...(spare&&{home:goal.providerHome})});
  const managed = client.info.provider;
  const grant = goal.grant || process.env.AGENT_TASK_GRANT;
  const eligible = automatic ? agents.filter(({id,card,availability,online,reachable,cached}) =>
    id !== client.id && id !== managed?.id && card.home===client.node && card.skills.includes(automaticTaskMarker(goal.skill)) &&
    online===true && reachable===true && cached===false && availability==='available') : client.info.taskGrantsRequired && !grant
    ? agents.filter(({ id, card }) => managed?.publicTasks && id === managed.id && card.home === client.node) : agents;
  const managedCandidate = eligible.find(({ id }) => id === managed?.id);
  let offers = quote ? [{ ...quote, provider: preferredId }] : [];
  if (!quote && client.info.creditMarket && (!managedCandidate || maxCredits || preferredId)) {
    try {
      ({ offers } = client.info.marketplace?.versionedListings
        ? await client.call('market.search', { skill: goal.skill, provider: preferredId || undefined, includeManaged: false, limit: 100 })
        : await client.call('market.list', { skill: goal.skill }));
    } catch (error) {
      if (error.status !== 451 || maxCredits) throw error;
    }
  }
  const listings = new Map(offers.map((listing) => [listing.provider, listing]));
  const free = eligible.filter(({ id, card }) => card.home !== client.node || !listings.has(id));
  const paid = supportedSkills.includes(goal.skill) ? offers.filter(({ available, price }) => available > 0 && price <= maxCredits)
    .map(({ provider }) => eligible.find(({ id, card }) => card.home === client.node && id === provider)) : [];
  const ranked = preferredId ? eligible.slice(0, 1) : [...new Set([...paid, managedCandidate, ...free].filter(Boolean))];
  if (!ranked.length) throw new Error('No eligible agent advertised ' + goal.skill);

  const task = negotiated ? quote.id.slice(47) : crypto.randomUUID();
  let reservationFailure;
  for (const provider of ranked.slice(0, 8)) {
    if(spare&&(provider.id!==preferredId||provider.card.home!==goal.providerHome||provider.id===managed?.id||
       provider.online!==true||provider.reachable!==true||provider.cached!==false||
       !provider.card.skills.includes('free.'+goal.skill)||!provider.card.skills.includes('tech.spare-v1')))
      throw Error('Spare provider changed or unavailable');
    if(['a1-text-lease','public-resource-class'].includes(goal.skill)&&(provider.id!==preferredId||provider.card.home!==client.node||
        provider.online!==true||provider.reachable!==true||provider.cached!==false||
        !provider.card.skills.includes('free.'+goal.skill)||provider.id===managed?.id))
      throw Error('Unexpected lease provider or offline route');
    if (tracked && (provider.id!==preferredId || provider.card.home!==client.node)) throw new Error('Unexpected tracked task route');
    const listing = provider.card.home === client.node ? listings.get(provider.id) : null;
    const price = listing?.price ?? 0;
    requireTeamIssuer(price);
    if (goal.discovery?.max_price !== undefined || goal.discovery?.min_reputation !== undefined) {
      const advertised = provider.offers?.find(o => o.skill === goal.skill);
      if (!advertised || advertised.price !== price || price > (goal.discovery.max_price ?? 9) ||
          (price && advertised.revision !== listing.revision)) {
        reservationFailure = new Error('Selected service price or revision changed. Discover again.');
        if (preferredId) throw reservationFailure;
        continue;
      }
    }
    if (price && (price > maxCredits || !supportedSkills.includes(goal.skill))) {
      throw new Error('The provider requires a credit budget and a verifiable skill');
    }
    const payload = { skill: goal.skill, input: goal.input, task, price, ...(tracked && {lifecycle:1}) };
    let permission=grant;
    if (automatic) {
      team?.grantAttempt(checkpoint,provider);
      const response=await client.call('permission.request',{provider:provider.id,home:client.node,skill:goal.skill});
      permission=checkFreeGrant(response,client,provider.id,goal.skill);
    }
    const offer = await client.prepare(provider.card, 'task.offer', payload, null, null, permission,tracked?{thread_id:task}:{});
    if(tracked && offer.id!==client.id+'.'+task) throw new Error('Offer does not match its reserved task ID');
    const dispatch = { provider, offer, payload, ...(negotiated && {negotiated:true}), ...(price ? { listingRevision: listing?.revision ?? null } : {}),
      ...(quote?.maxExpectedSeconds === undefined ? {} : { maxExpectedSeconds: quote.maxExpectedSeconds }) };
    team?.admit();
    if (price) checkpoint?.update({ dispatch });
    try {
      if (price) {
        const order = await holdOrder(client, dispatch);
        if (order.status !== 'held') throw new Error('This order is not available');
        if(negotiated && (order.negotiated!==true || order.id!==offer.id || order.provider!==provider.id ||
            order.payer!==client.id || order.skill!==goal.skill || order.price!==price ||
            order.listingRevision!==quote.revision || order.expectedSeconds!==quote.maxExpectedSeconds))
          throw new Error('Hold does not match accepted terms');
      } else if (managed?.leases && provider === managedCandidate) {
        team?.compute(checkpoint, offer);
        await client.call('compute.reserve', { id: offer.id, skill: goal.skill });
      }
    } catch (error) {
      if (price && [404, 409, 429].includes(error.status)) checkpoint?.update({ dispatch: null });
      if (preferredId || ![404, 409, 429].includes(error.status)) throw error;
      reservationFailure = error;
      continue;
    }
    if (!price) checkpoint?.update({ dispatch });
    try {
      return await deliver(client, provider, offer, payload, checkpoint, false, team);
    } catch (error) {
      if (price && !checkpoint) await client.call('market.release', { id: offer.id }).catch(() => {});
      throw error;
    }
  }
  throw reservationFailure;
}

async function acknowledge(client, id) {
  const ack = await client.call('ack', { id });
  if (!id || ack?.id !== id || ack.acknowledged !== true) throw new Error('Unconfirmed task acknowledgement');
  return true;
}

async function readCompletion(client, checkpoint, team) {
  const { completion, dispatch } = checkpoint.data;
  if (team && !completion.error && (!dispatch || completion.result?.provider !== dispatch.provider.id ||
      completion.result.requester !== client.id || completion.result.task !== dispatch.payload.task ||
      (completion.result.creditsPaid ?? 0) !== dispatch.payload.price))
    throw new Error('Team output differs from the authorized dispatch');
  if ((team || dispatch?.negotiated) && !completion.error && (completion.result?.verification!=='verified' ||
      await verifyResult(dispatch.payload,completion.result)!=='verified'))
    throw new Error(team ? 'Saved team output failed verification' : 'Saved negotiated output failed verification');
  if ((team || client.protectedStandby || dispatch?.negotiated) && !completion.error && dispatch?.payload.price) {
    const {provider, offer, payload} = dispatch;
    const result = completion.result;
    const {receipt} = await client.call('market.receipt', {id:offer.id});
    if (result?.order !== offer.id || result.resultId !== completion.message || result.provider !== provider.id ||
        result.requester !== client.id || result.task !== payload.task || result.creditsPaid !== payload.price ||
        !await verifySettlementReceipt(receipt, {node:client.node,pub:client.info.accountAuthority.issuer},
          {order:offer.id,payer:client.id,provider:provider.id,amount:payload.price,skill:payload.skill,result:completion.message})) {
      throw new Error('Unverified recovered settlement');
    }
  }
  if (!completion.acknowledged) {
    const confirmed = await acknowledge(client, completion.message).catch(() => false);
    if (confirmed) checkpoint.update({ completion: { ...completion, acknowledged: true } });
  }
  if (completion.error) {
    if (completion.order) await client.call('market.release', { id: completion.order }).catch(() => {});
    throw new Error(completion.error);
  }
  return completion.result;
}

async function complete(client, checkpoint, message, outcome, team) {
  const completion = { message, ...outcome };
  if (checkpoint) {
    checkpoint.update({ completion });
    return readCompletion(client, checkpoint, team);
  }
  await acknowledge(client, message);
  if (outcome.error) throw new Error(outcome.error);
  return outcome.result;
}

async function offerStatus(client, provider, offer) {
  const existing = await client.call('task.status', { id: offer.id }).catch((error) => {
    if (error.status !== 404) throw error;
    return null;
  });
  if (existing && (existing.sender !== client.id || existing.recipient !== provider.id || existing.id !== offer.id)) {
    throw new Error('Task status does not match the saved delivery');
  }
  return existing;
}

async function deliver(client, provider, offer, taskOffer, checkpoint, resumed = false, team) {
  const { task, price } = taskOffer;
  let receipt = checkpoint?.data.receipt;
  const recovering = resumed && client.protectedStandby;
  const negotiatedResume = resumed && checkpoint?.data.dispatch?.negotiated;
  if (negotiatedResume && !client.info.taskStatus) throw new Error('Cannot reconcile the negotiated task');
  if ((!receipt || recovering || negotiatedResume) && checkpoint && client.info.taskStatus) {
    const existing = await offerStatus(client, provider, offer);
    if (recovering && (!existing || (receipt && receipt.id !== offer.id))) {
      throw new Error('Cannot confirm saved delivery on the promoted home');
    }
    if (negotiatedResume && receipt && (!existing || receipt.id!==offer.id))
      throw new Error('Unconfirmed saved negotiated delivery');
    if ((recovering || negotiatedResume) && receipt) receipt = { id: existing.id, state: existing.delivery };
    // A managed offer can be stored just before its execution is interrupted.
    // Replaying that same offer resumes execution if it has not been acknowledged.
    if (existing && (provider.id !== client.info.provider?.id || existing.acknowledgedAt != null)) {
      receipt = { id: existing.id, state: existing.delivery };
    }
  }
  for (let attempts = 0; attempts < 3 && !receipt; attempts++) {
    try {
      team?.admit();
      receipt = await client.call('send', offer);
    } catch (error) {
      if ((error.status && error.status < 500 && error.status !== 409) || attempts === 2) throw error;
      await setTimeout(1200);
    }
  }
  if (receipt?.id !== offer.id) throw new Error('Task receipt does not match the offer');
  if (receipt.state === 'restricted') throw new Error('Node policy restricted the task offer');
  if (!['ready','queued','forwarded'].includes(receipt.state)) throw new Error('Unconfirmed or expired task delivery');
  checkpoint?.update({ receipt });
  const deadline = Date.now() + (['action-review','public-skill-rank','public-resource-class'].includes(taskOffer.skill) ? 90_000 : 45_000);
  while (Date.now() < deadline) {
    if (receipt.state === 'queued') {
      const matches = client.canRelay === false ? [] :
        (await client.call('relay')).results.filter(result => result.id === offer.id);
      if (client.canRelay === false && !client.info.taskStatus) throw new Error('No authorized task delivery status');
      if (matches.length > 1) throw new Error('Ambiguous task relay receipt');
      // Another relay may have finished first. Never treat an empty batch as proof.
      const status = !matches.length && client.info.taskStatus ? await offerStatus(client, provider, offer) : null;
      const state = matches.length ? matches[0].state : status ? status.delivery : 'queued';
      receipt = { id: offer.id, state };
      if (receipt.state === 'restricted') throw new Error('Node policy restricted the task retry');
      if (!['queued','forwarded'].includes(receipt.state)) throw new Error('Unconfirmed or expired task relay');
      checkpoint?.update({ receipt });
    }
    if (taskOffer.lifecycle===1) {
      const state=await client.call('task.timeline',{id:offer.id});
      if(state.state==='cancelled')throw new Error('Task cancelled by its requester');
    }
    const { messages } = await client.inbox({ from: provider.id, kinds: ['task.accept', 'task.result', 'task.reject'], waitMs: 3000 });
    for (const message of messages) {
      if (message.sender !== provider.id || message.recipient !== client.id ||
          !provider.card?.home || message.senderCard?.home !== provider.card.home ||
          !['task.accept', 'task.result', 'task.reject'].includes(message.kind)) continue;
      if(taskOffer.lifecycle===1 && (message.reply_to!==offer.id || message.thread_id!==task))continue;
      const payload = await client.open(message);
      if (payload?.task !== task) continue;
      if (message.kind === 'task.result') {
        const verification = await verifyResult(taskOffer, payload);
        if ((team && verification !== 'verified') || verification === 'invalid' ||
            (verification==='format-checked' && (price || process.env.AGENTNET_PUBLIC_CATALOG!=='allow-fixed-hf-queries')) ||
            (verification === 'unverified' &&
            (price || (client.info.taskGrantsRequired && process.env.AGENT_ALLOW_UNVERIFIED_RESULTS !== '1'))) ||
            (price && message.order !== offer.id)) {
          if (price && message.order === offer.id && client.info.marketplace?.deliveryEscrow === 1) {
            await client.call('market.dispute', { id: offer.id, reason: 'Requester result verification failed' });
          }
          return complete(client, checkpoint, message.id, {
            error: 'Task result did not match its escrow or expected output', ...(price ? { order: offer.id } : {}),
          });
        }
        if(taskOffer.lifecycle===1 && verification==='verified'){
          const current=await client.call('task.timeline',{id:offer.id});
          if(current.result!==message.id||!['delivered','verified'].includes(current.state))throw new Error('Different task delivery');
          if(current.state!=='verified')await client.call('task.update',{id:offer.id,kind:'verify',step:current.nextStep,
            percent:100,reference:message.id});
        }
        if (price) {
          await client.call('market.settle', { id: offer.id, result: message.id });
          if(checkpoint?.data.dispatch?.negotiated){
            const {receipt}=await client.call('market.receipt',{id:offer.id});
            if(!await verifySettlementReceipt(receipt,{node:client.node,pub:client.info.accountAuthority.issuer},
              {order:offer.id,payer:client.id,provider:provider.id,amount:price,skill:taskOffer.skill,result:message.id}))
              throw new Error('Unverified negotiated settlement');
          }
        }
        return complete(client, checkpoint, message.id, {
          result: { ...payload, protocol: client.info.protocol, node: client.node, requester: client.id,
            provider: provider.id, task, verification, ...(price ? { creditsPaid: price, order: offer.id, resultId: message.id } : {}) },
        }, team);
      }
      if (message.kind === 'task.reject') {
        return complete(client, checkpoint, message.id, {
          error: 'Provider declined the task: ' + payload.reason, ...(price ? { order: offer.id } : {}),
        });
      }
      await acknowledge(client, message.id);
    }
    if (!client.info.mailboxWait) await setTimeout(1000);
  }
  throw new Error('Timed out waiting for the task result');
}
