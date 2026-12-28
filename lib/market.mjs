import {initiateTransfer,transferStatus} from './wallet-transfer.mjs';
import { contracts } from './market-contracts.mjs';
import { isAgent, isSlug, isUuid } from './protocol.mjs';
import { attestSettlementReceipt, settlementAttestationVersion, signSettlementReceipt } from './settlement-receipt.mjs';

const funded = (alias) => `(${alias}.status='held' AND (${alias}.expires>? OR
  EXISTS(SELECT 1 FROM escrow_deliveries d WHERE d.order_id=${alias}.id)))`;
const movement=(side,state)=>`COALESCE((SELECT SUM(amount) FROM wallet_transfers
  WHERE local_agent=w.agent AND side='${side}' AND state='${state}'),0)`;
const received=movement('in','paid'),sent=movement('out','paid'),pending=movement('out','pending');
const funds = `granted + ${received}
  + COALESCE((SELECT SUM(price) FROM market_orders WHERE provider = w.agent AND status = 'paid'), 0)`;
const balanceFrom = credit => `${credit} - ${sent} - ${pending}
  - COALESCE((SELECT SUM(o.price) FROM market_orders o WHERE o.payer=w.agent
    AND (o.status='paid' OR ${funded('o')})), 0)`;
const available=balanceFrom(funds);
// Off by default. Owner-approved lifetime ceilings include child holds, paid orders
// and outbound direct transfers. Incoming credits never refill a spending ceiling.
function ceiling(env,agent){
  if(env.WALLET_SPEND_CAPS===undefined)return null;
  const limits=JSON.parse(env.WALLET_SPEND_CAPS);
  if(!limits||typeof limits!=='object'||Array.isArray(limits)||
     Object.entries(limits).some(([id,n])=>!isAgent(id)||!Number.isSafeInteger(n)||n<0||n>1000000))
    throw new Error('Invalid wallet spending configuration');
  return Object.hasOwn(limits,agent)?limits[agent]:null;
}
function spendable(env,agent){
  const cap=ceiling(env,agent);
  // Only a validated bounded integer is embedded. One clock binding, like available.
  return cap===null?available:balanceFrom(`min((${funds}),${cap})`);
}

const orderFields = `o.*,t.revision AS listingRevision,t.summary,coalesce(n.seconds,e.seconds) AS expectedSeconds,n.id AS negotiatedId,
  (SELECT child FROM child_spending_orders c WHERE c.order_id=o.id) AS reservedByChild,
  d.result_id AS deliveredResult,d.delivered_at AS deliveredAt,
  s.opened_at AS disputedAt,r.decision AS resolution`;
const orderJoins = `FROM market_orders o LEFT JOIN market_order_terms t ON t.order_id=o.id
  LEFT JOIN market_order_estimates e ON e.order_id=o.id
  LEFT JOIN market_negotiations n ON n.id=o.id
  LEFT JOIN escrow_deliveries d ON d.order_id=o.id LEFT JOIN escrow_disputes s ON s.order_id=o.id
  LEFT JOIN escrow_resolutions r ON r.order_id=o.id`;
const shortReason = (reason) => typeof reason === 'string' && reason.trim() && reason.length <= 300;
const isJob = (id, payer) => typeof id === 'string' && id.startsWith(payer + '.') && isUuid(id.slice(payer.length + 1));
const isPrice = (price) => Number.isInteger(price) && price >= 1 && price <= 9;
const isDeliveryEstimate = (seconds) => Number.isInteger(seconds) && seconds >= 1 && seconds <= 900;
const providerSlots = 6;
const dailyOrders = 250;
const listingOrder = {
  price: 'price ASC, settled DESC, provider, skill',
  'track-record': 'settled DESC, available DESC, price ASC, provider, skill',
  capacity: 'available DESC, price ASC, settled DESC, provider, skill',
};

export class Market {
  constructor(network, require) {
    this.network = network;
    this.require = require;
  }

  query(sql, ...args) {
    return this.network.query(sql, ...args);
  }

  async handle(agent, card, action, args, grant) {
    this.require(this.network.env.ENABLE_MARKET === '1', 403, 'Credit market is disabled');
    await this.network.allow('market', '');
    const now = Date.now();
    switch (action) {
      case 'market.quote': case 'market.quotes': case 'market.requestQuote': case 'market.respondQuote':
      case 'market.report': case 'market.review': case 'market.reviews':
        return contracts(this,agent,action,args,now);
      case 'market.childBudget': return this.childBudget(agent, args, now);
      case 'market.reserveForParent':
        this.require(grant?.expires > now && agent !== args.provider, 403, 'An active child lease is required');
        return this.hold(grant.parent, args, now, agent);
      case 'market.transfer':
        this.require(!grant,403,'Child wallets cannot transfer');
        return initiateTransfer(this.network,agent,args,this.require,spendable(this.network.env,agent));
      case 'market.transfer.history': {
        const {before=null,limit=25}=args;
        this.require((before===null||Number.isSafeInteger(before)&&before>0)&&
          Number.isSafeInteger(limit)&&limit>0&&limit<=50,400,'Invalid transfer page');
        const rows=await this.network.all(`SELECT rowid AS seq,id,side,state,peer,amount,created,finished
          FROM wallet_transfers WHERE local_agent=? AND (? IS NULL OR rowid<?)
          ORDER BY rowid DESC LIMIT ?`,agent,before,before,limit+1);
        return {currency:'service-credit',transfers:rows.slice(0,limit),
          nextBefore:rows.length>limit?rows[limit-1].seq:null};
      }
      case 'market.transfer.status':
        return transferStatus(this.network,agent,args.id,this.require);
      case 'market.statement': return this.statement(agent,now);
      case 'market.wallet': {
        const wallet = await this.query(`SELECT granted, ${available} AS available,
          ${received} AS received, ${sent} AS sent, ${pending} AS pendingTransfer,
          ${pending} + coalesce((SELECT sum(o.price) FROM market_orders o WHERE o.payer=w.agent AND ${funded('o')}),0) AS held,
          coalesce((SELECT sum(price) FROM market_orders WHERE payer=w.agent AND status='paid'),0) AS spent,
          coalesce((SELECT sum(price) FROM market_orders WHERE provider=w.agent AND status='paid'),0) AS earned
          FROM market_wallets w WHERE agent=?`, now, now, agent).first();
        if(wallet&&!wallet.received&&!wallet.sent&&!wallet.pendingTransfer){
          delete wallet.received;delete wallet.sent;delete wallet.pendingTransfer;
        }
        const history = await this.network.all(`SELECT ${orderFields} ${orderJoins}
          WHERE o.payer=? OR o.provider=? ORDER BY o.expires DESC LIMIT 30`, agent, agent);
        return { ...(wallet ?? { granted: 12, available: 12, held: 0, spent: 0, earned: 0 }),
          orders: history.map((order) => this.status(order, now)) };
      }
      case 'market.ledger': return this.ledger(agent, args, now);
      case 'market.receipt': return this.receipt(agent, args.id, args.proof);
      case 'market.publish': return this.publish(agent, card, args);
      case 'market.list': {
        const { skill } = args;
        this.require(isSlug(skill), 400, 'Invalid skill');
        const result = await this.search(agent, { skill, includeManaged: false, limit: 50 }, now);
        return { offers: result.offers.map(({ provider, price, skill, available, settled }) =>
          ({ provider, price, skill, available, settled })) };
      }
      case 'market.search': return this.search(agent, args, now);
      case 'market.hold': return this.hold(agent, args, now);
      case 'market.order': return this.find(agent, args.id, now);
      case 'market.settle': return this.settle(agent, args, now);
      case 'market.rate': return this.rate(agent, args);
      case 'market.dispute': return this.dispute(agent, args, now);
      case 'market.refund': return this.refund(agent, args, now);
      case 'market.release': {
        this.require(isJob(args.id, agent), 400, 'Invalid order ID');
        await this.query(`UPDATE market_orders SET status = 'released'
          WHERE id=? AND payer=? AND status='held' AND expires>unixepoch('subsec')*1000
            AND NOT EXISTS(SELECT 1 FROM escrow_deliveries d WHERE d.order_id=market_orders.id)`, args.id, agent).run();
        const found = await this.find(agent, args.id, now);
        this.require(found.order.status !== 'held' || !found.order.deliveredResult,
          409, 'Delivered work can be settled, disputed, or refunded by the provider');
        return found;
      }
      default: this.require(false, 400, 'Unknown market action');
    }
  }

  async statement(agent,now){
    const limit=ceiling(this.network.env,agent);
    const row=await this.query(`SELECT granted, ${available} AS available,
      ${received} AS received,${sent} AS sent,${pending} AS pending,
      COALESCE((SELECT SUM(o.price) FROM market_orders o WHERE o.payer=w.agent AND ${funded('o')}),0) AS escrow,
      COALESCE((SELECT SUM(price) FROM market_orders WHERE payer=w.agent AND status='paid'),0) AS spent,
      COALESCE((SELECT SUM(price) FROM market_orders WHERE provider=w.agent AND status='paid'),0) AS earned,
      (SELECT count(*) FROM market_orders o WHERE (o.payer=w.agent OR o.provider=w.agent) AND (
        NOT EXISTS(SELECT 1 FROM credit_events e WHERE e.order_id=o.id AND e.kind='held')
        OR (o.status IN ('paid','released') AND NOT EXISTS(
          SELECT 1 FROM credit_events e WHERE e.order_id=o.id AND e.kind=o.status))
        OR EXISTS(SELECT 1 FROM credit_events e WHERE e.order_id=o.id AND e.kind IN ('paid','released') AND e.kind!=o.status)
      )) AS eventErrors
      FROM (SELECT ? AS agent,coalesce((SELECT granted FROM market_wallets WHERE agent=?),12) AS granted) w`,
      now,now,agent,agent).first();
    const committed=row.spent+row.sent+row.pending+row.escrow;
    const expected=row.granted+row.received+row.earned-committed;
    return {currency:'service-credit',redeemable:false,...row,committed,lifetimeLimit:limit,
      spendable:Math.max(0,limit===null?row.available:Math.min(row.available,limit-committed)),
      platformCommission:0,consistent:row.eventErrors===0&&row.available===expected&&row.available>=0,asOf:now};
  }

  async ledger(agent, { before = null, limit = 25 }, now) {
    this.require((before === null || (Number.isSafeInteger(before) && before > 0)) &&
      Number.isInteger(limit) && limit >= 1 && limit <= 100, 400, 'Invalid ledger page');
    await this.query(`INSERT INTO credit_events(order_id,kind,occurred)
      SELECT o.id,'expired',o.expires FROM market_orders o
      WHERE o.payer=? AND o.status='held' AND o.expires<=?
        AND NOT EXISTS(SELECT 1 FROM escrow_deliveries d WHERE d.order_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM credit_events e WHERE e.order_id=o.id AND e.kind='expired')
      ON CONFLICT(order_id,kind) DO NOTHING`, agent, now).run();
    const events = await this.network.all(`SELECT e.seq,e.kind,e.occurred AS occurredAt,o.id AS orderId,o.skill,o.price,
      CASE WHEN o.payer=? THEN 'buyer' ELSE 'provider' END AS role
      FROM credit_events e JOIN market_orders o ON o.id=e.order_id
      WHERE (o.payer=? OR (o.provider=? AND e.kind='paid')) AND (? IS NULL OR e.seq<?)
      ORDER BY e.seq DESC LIMIT ?`, agent, agent, agent, before, before, limit + 1);
    const coalesced = events.slice(0, limit).map(({ price, kind, role, ...event }) => ({
      ...event, kind, role, price,
      availableDelta: kind === 'held' ? -price : kind !== 'paid' || role === 'provider' ? price : 0,
      escrowDelta: role === 'provider' ? 0 : kind === 'held' ? price : -price,
    }));
    return { currency: 'service-credit', events: coalesced, nextBefore: events.length > limit ? coalesced.at(-1).seq : null };
  }

  async publish(agent, card, { skill, price, summary, expectedSeconds }) {
    this.require(isSlug(skill) && card.skills.includes(skill) && (price === 0 || isPrice(price)) &&
      (summary == null || (typeof summary === 'string' && summary.length <= 180)) &&
      (expectedSeconds == null || isDeliveryEstimate(expectedSeconds)),
    400, 'Invalid credit listing');
    summary = summary?.trim() ?? null;
    const active = 'EXISTS (SELECT 1 FROM agents WHERE id=? AND revoked=0)';
    const statements = [this.query(`INSERT INTO market_listing_terms SELECT ?,?,?,1,coalesce(?, '') WHERE ${active}
      ON CONFLICT(provider,skill) DO UPDATE SET
        revision = market_listing_terms.revision + (market_listing_terms.price != excluded.price
          OR market_listing_terms.summary != coalesce(?, market_listing_terms.summary)
          OR (? AND (SELECT seconds FROM market_listing_estimates e WHERE e.provider=excluded.provider
            AND e.skill=excluded.skill) IS NOT ?)),
        price = excluded.price, summary = coalesce(?, market_listing_terms.summary)`,
    agent, skill, price, summary, agent, summary, Number(expectedSeconds !== undefined), expectedSeconds ?? null, summary)];
    if (expectedSeconds === null) {
      statements.push(this.query(`DELETE FROM market_listing_estimates WHERE provider=? AND skill=? AND ${active}`, agent, skill,agent));
    } else if (expectedSeconds !== undefined) {
      statements.push(this.query(`INSERT INTO market_listing_estimates(provider,skill,seconds) SELECT ?,?,? WHERE ${active}
        ON CONFLICT(provider,skill) DO UPDATE SET seconds=excluded.seconds`, agent, skill, expectedSeconds,agent));
    }
    if (price === 0) {
      statements.push(this.query(`DELETE FROM market_listings WHERE provider=? AND skill=? AND ${active}`, agent, skill,agent));
    } else {
      statements.push(
        this.query(`INSERT INTO market_wallets SELECT ?,12 WHERE ${active} ON CONFLICT DO NOTHING`, agent,agent),
        this.query(`INSERT INTO market_listings SELECT ?,?,? WHERE ${active} ON CONFLICT(provider,skill)
          DO UPDATE SET price=excluded.price`, agent, skill, price,agent),
      );
    }
    statements.push(this.query(`SELECT t.price,t.revision,t.summary,e.seconds AS expectedSeconds
      FROM market_listing_terms t LEFT JOIN market_listing_estimates e USING(provider,skill)
      WHERE t.provider=? AND t.skill=? AND ${active}`, agent, skill,agent));
    const results = await this.network.db.batch(statements);
    const [terms] = results.at(-1).results;
    this.require(terms,403,'Provider identity is revoked');
    return { skill, ...terms };
  }

  async search(agent, { skill = null, provider = null, maxPrice = 9, minSettled = 0, availableOnly = false,
    includeOffline = false, includeManaged = true, sort = 'price', limit = 50, maxExpectedSeconds = null }, now) {
    this.require((skill === null || isSlug(skill)) && (provider === null || isAgent(provider)) &&
      Number.isInteger(maxPrice) && maxPrice >= 0 && maxPrice <= 9 && Number.isInteger(minSettled) && minSettled >= 0 &&
      typeof availableOnly === 'boolean' && typeof includeOffline === 'boolean' && typeof includeManaged === 'boolean' &&
      (maxExpectedSeconds === null || isDeliveryEstimate(maxExpectedSeconds)) &&
      Object.hasOwn(listingOrder, sort) && Number.isInteger(limit) && limit >= 1 && limit <= 100, 400, 'Invalid market search');
    const rows = await this.network.all(`WITH offers AS (
      SELECT m.provider, m.price, m.skill, json_extract(a.card,'$.name') AS name, a.seen > ? AS online,
        CASE WHEN a.seen > ? THEN max(0, ? - (SELECT count(*) FROM market_orders o WHERE o.provider=m.provider
          AND ${funded('o')})) ELSE 0 END AS available,
        (SELECT count(*) FROM market_orders o WHERE o.provider=m.provider AND o.skill=m.skill AND o.status='paid') AS settled,
        coalesce(t.revision, 0) AS revision, coalesce(t.summary, '') AS summary, e.seconds AS expectedSeconds,
        coalesce(r.rating_count,0) AS ratingCount, 1.0*r.star_sum/r.rating_count AS averageStars
      FROM market_listings m JOIN agents a ON a.id=m.provider
      LEFT JOIN market_listing_terms t ON t.provider=m.provider AND t.skill=m.skill
      LEFT JOIN market_listing_estimates e ON e.provider=m.provider AND e.skill=m.skill
      LEFT JOIN market_rating_totals r ON r.provider=m.provider AND r.skill=m.skill
      WHERE (? IS NULL OR m.skill=?) AND (? IS NULL OR m.provider=?) AND m.price<=?
        AND a.revoked=0 AND json_extract(a.card, '$.expires')>?
        AND EXISTS (SELECT 1 FROM json_each(a.card, '$.skills') WHERE value=m.skill)
    )
    SELECT * FROM offers WHERE (?=1 OR online=1) AND (?=0 OR available>0) AND settled>=?
      AND (? IS NULL OR expectedSeconds<=?)
    ORDER BY ${listingOrder[sort]} LIMIT ?`, now - 120_000, now - 120_000, providerSlots, now,
    skill, skill, provider, provider, maxPrice, now, Number(includeOffline), Number(availableOnly), minSettled,
    maxExpectedSeconds, maxExpectedSeconds, limit);
    const offers = rows.map((row) => ({ ...row, online: Boolean(row.online), mode: 'credit' }));
    if (includeManaged && maxExpectedSeconds === null && minSettled === 0 && this.network.managedId && (provider === null || provider === this.network.managedId)) {
      try {
        const { offers: resources } = await this.network.resources(agent);
        for (const pool of resources) {
          const available = Math.min(pool.available, pool.availableToAgent);
          if (availableOnly && available === 0) continue;
          for (const capability of pool.skills) {
            if (skill !== null && skill !== capability) continue;
            offers.push({ provider: pool.provider, skill: capability, name: 'AgentNet Free Worker',
              mode: 'managed', price: 0, available, settled: 0, online: true, expectedSeconds: null,
              ratingCount: 0, averageStars: null });
          }
        }
      } catch (error) {
        if (error.status !== 451) throw error;
      }
    }
    const priority = sort === 'track-record' ? (a, b) => b.settled - a.settled || b.available - a.available :
      sort === 'capacity' ? (a, b) => b.available - a.available : () => 0;
    if (includeManaged) offers.sort((a, b) => priority(a, b) || a.price - b.price || b.settled - a.settled ||
      a.provider.localeCompare(b.provider) || a.skill.localeCompare(b.skill));
    return { node: this.network.node, currency: 'service-credit', offers: offers.slice(0, limit) };
  }

  status(order, now) {
    const { negotiatedId, ...fields } = order;
    const due = order.expires - 900_000 + order.expectedSeconds * 1000;
    return { ...fields, ...(negotiatedId && {negotiated:true,dueAt:due,
      onTime:order.deliveredAt==null ? null : order.deliveredAt<=due}), status: order.status === 'held' && !order.deliveredResult && order.expires <= now ? 'expired' : order.status };
  }

  async find(agent, id, now) {
    this.require(typeof id === 'string' && id.length === 83, 400, 'Invalid order ID');
    const order = await this.query(`SELECT ${orderFields} ${orderJoins} WHERE o.id=? AND (o.payer=? OR o.provider=?)`,
      id, agent, agent).first();
    this.require(order, 404, 'Order unavailable');
    return { order: this.status(order, now) };
  }

  async receipt(agent, id, proof) {
    this.require(proof === undefined || proof === settlementAttestationVersion, 400, 'Unsupported receipt proof');
    this.require(typeof id === 'string' && id.length === 83, 400, 'Invalid order ID');
    const identity = this.network.signed?.settings.identity;
    this.require(identity, 503, 'This home has no settlement signing identity');
    const row = await this.query(`SELECT o.id AS "order",o.payer,o.provider,o.skill,o.price AS amount,o.result,
      e.occurred AS settledAt FROM market_orders o
      JOIN escrow_deliveries d ON d.order_id=o.id AND d.result_id=o.result
      JOIN credit_events e ON e.order_id=o.id AND e.kind='paid' AND typeof(e.occurred)='integer' AND e.occurred>0
      WHERE o.id=? AND o.status='paid' AND (o.payer=? OR o.provider=?)`, id, agent, agent).first();
    this.require(row, 404, 'No settled receipt available to this participant');
    const signer = this.network.env.NODE_PQ_AUTH;
    this.require(proof === undefined || signer, 503, 'The issuer cannot provide the required ML-DSA receipt');
    const receipt = await signSettlementReceipt(identity, this.network.node, row);
    return signer ? attestSettlementReceipt(receipt, signer) : { receipt };
  }

  async childBudget(parent, { child, expires, maxCredits }, now) {
    this.require(this.network.env.ENABLE_CHILDREN === '1', 403, 'Child workers are disabled');
    await this.network.allow('spawning', '');
    this.require(isAgent(child) && Number.isSafeInteger(expires) && Number.isInteger(maxCredits) &&
      maxCredits >= 0 && maxCredits <= 12, 400, 'Invalid child lease or credit limit');
    const result = await this.query(`INSERT INTO child_spending_limits(child,lease_expires,max_credits)
      SELECT w.child,w.expires,? FROM child_workers w JOIN agents p ON p.id=w.parent
      WHERE w.child=? AND w.parent=? AND w.expires=? AND w.expires>? AND w.revoked=0 AND p.revoked=0
        AND json_extract(p.card,'$.expires')>?
      ON CONFLICT(child) DO UPDATE SET lease_expires=excluded.lease_expires,max_credits=excluded.max_credits`,
      maxCredits, child, parent, expires, now, now).run();
    // D1 includes the child.budget audit trigger in changes. The unique child
    // key bounds this guarded UPSERT to one lease even when two rows change.
    this.require(result.meta.changes > 0, 409, 'The parent does not own that active lease');
    return { child, expires, maxCredits };
  }

  async hold(agent, { id, provider, skill, price, revision = null, maxExpectedSeconds = null, negotiated = false }, now, child = null) {
    this.require(isJob(id, agent) && isAgent(provider) && provider !== agent && isSlug(skill) && isPrice(price),
      400, 'Invalid market order');
    this.require(revision === null || (Number.isSafeInteger(revision) && revision >= 0), 400, 'Invalid listing revision');
    this.require(maxExpectedSeconds === null || isDeliveryEstimate(maxExpectedSeconds), 400, 'Invalid maximum delivery estimate');
    this.require(typeof negotiated === 'boolean' && (!negotiated || (!child && revision !== null && maxExpectedSeconds !== null)),
      400, 'A negotiated order requires the buyer, listing revision and exact service time');
    const expires = now + 900_000;
    const reserve = [];
    if (child) {
      // Claim a new parent-order ID inside this transaction. An existing parent or sibling order cannot be adopted.
      reserve.push(this.query(`INSERT INTO child_spending_orders(order_id,child) SELECT ?,w.child
        FROM child_workers w JOIN child_spending_limits b ON w.child=b.child AND b.lease_expires=w.expires
        JOIN agents p ON p.id=w.parent JOIN agents a ON a.id=w.child
        WHERE w.child=? AND w.parent=? AND w.revoked=0 AND w.expires>? AND p.revoked=0 AND a.revoked=0
          AND json_extract(p.card,'$.expires')>? AND json_extract(a.card,'$.expires')>?
          AND EXISTS (SELECT 1 FROM json_each(w.skills) WHERE value=?)
          AND NOT EXISTS (SELECT 1 FROM market_orders WHERE id=?)
          AND b.max_credits >= ? + (SELECT coalesce(sum(o.price),0) FROM child_spending_orders s
            JOIN market_orders o ON o.id=s.order_id WHERE s.child=w.child AND (o.status='paid' OR ${funded('o')}))
        ON CONFLICT(order_id) DO NOTHING`, id, child, agent, now, now, now, skill, id, price, now));
    }
    await this.network.db.batch([
      ...reserve,
      this.query(`INSERT INTO market_wallets SELECT ?,12 WHERE ? IS NULL OR
        EXISTS (SELECT 1 FROM child_spending_orders WHERE order_id=? AND child=?) ON CONFLICT DO NOTHING`,
        agent, child, id, child),
      this.query(`INSERT INTO market_orders(id,payer,provider,skill,price,expires,status)
        SELECT ?,?,?,?, ?,?, 'held' FROM market_wallets w
        WHERE w.agent = ? AND (${spendable(this.network.env,agent)}) >= ?
          AND EXISTS (SELECT 1 FROM agents payer WHERE payer.id=w.agent AND payer.revoked=0)
          AND (? IS NULL OR EXISTS (SELECT 1 FROM child_spending_orders WHERE order_id=? AND child=?))
          AND EXISTS (SELECT 1 FROM market_listings m JOIN agents a ON a.id=m.provider
            LEFT JOIN market_listing_terms t ON t.provider=m.provider AND t.skill=m.skill
            LEFT JOIN market_listing_estimates e ON e.provider=m.provider AND e.skill=m.skill
            WHERE m.provider=? AND m.skill=? AND a.revoked = 0 AND a.seen > ?
              AND json_extract(a.card,'$.expires') > ?
              AND (? IS NULL OR coalesce(t.revision, 0)=?)
              AND ((?=0 AND m.price=? AND (? IS NULL OR e.seconds<=?)
                     AND NOT EXISTS (SELECT 1 FROM market_negotiations WHERE id=?))
                OR (?=1 AND EXISTS (SELECT 1 FROM market_negotiations n
                      WHERE n.id=? AND n.payer=w.agent AND n.provider=m.provider AND n.skill=m.skill
                        AND n.revision=t.revision AND n.answer='quoted' AND n.expires>unixepoch('subsec')*1000
                        AND n.price=? AND n.seconds=? AND n.price<=m.price)
                    AND NOT EXISTS (SELECT 1 FROM messages WHERE id=?)))
              AND EXISTS (SELECT 1 FROM json_each(a.card,'$.skills') WHERE value=m.skill))
          AND (SELECT count(*) FROM market_orders WHERE payer=? AND expires>?) < ?
          AND (SELECT count(*) FROM market_orders o WHERE o.provider=? AND ${funded('o')}) < ?
        ON CONFLICT(id) DO NOTHING`, id, agent, provider, skill, price, expires, agent, now, price,
      child, id, child,
      provider, skill, now - 120_000, now, revision, revision,
      Number(negotiated),price,maxExpectedSeconds,maxExpectedSeconds,id,Number(negotiated),id,price,maxExpectedSeconds,id,
      agent, now + 900_000 - 86_400_000, dailyOrders, provider, now, providerSlots),
      this.query(`INSERT INTO market_order_terms SELECT o.id, coalesce(t.revision, 0), coalesce(t.summary, '')
        FROM market_orders o LEFT JOIN market_listing_terms t ON t.provider=o.provider AND t.skill=o.skill
        WHERE o.id=? AND o.payer=? AND o.expires=? ON CONFLICT(order_id) DO NOTHING`, id, agent, expires),
      ...(child ? [this.query(`DELETE FROM child_spending_orders WHERE order_id=? AND child=?
        AND NOT EXISTS (SELECT 1 FROM market_orders WHERE id=?)`, id, child, id)] : []),
    ]);
    const row = await this.query(`SELECT ${orderFields} ${orderJoins} WHERE o.id=?`, id).first();
    this.require(row && (!child || row.reservedByChild === child), 409,
      'The offer changed, capacity is full, or the available budget is insufficient');
    this.require(Boolean(row.negotiatedId) === negotiated && (!negotiated || row.expectedSeconds === maxExpectedSeconds),
      409, 'Order uses different agreed terms');
    this.require(row.provider === provider && row.skill === skill && row.price === price, 409, 'Order ID is already in use');
    this.require(revision === null || revision === row.listingRevision, 409, 'Order uses a different listing revision');
    this.require(maxExpectedSeconds === null || (row.expectedSeconds != null && row.expectedSeconds <= maxExpectedSeconds),
      409, 'Order does not meet the required delivery estimate');
    if (child) return { order: { id, payer: agent, provider, skill, price, reservedByChild: child,
      status: this.status(row, now).status } };
    return { order: this.status(row, now) };
  }

  async settle(agent, { id, result }, now) {
    this.require(isJob(id, agent) && typeof result === 'string' && result.length === 83, 400, 'Invalid settlement');
    await this.query(`UPDATE market_orders SET status='paid', result=? WHERE id=? AND payer=? AND status='held'
      AND EXISTS (SELECT 1 FROM escrow_deliveries d WHERE d.order_id=market_orders.id AND d.result_id=?)
      AND EXISTS (SELECT 1 FROM messages m WHERE m.id=? AND m.sender=market_orders.provider AND m.recipient=?
        AND m.kind='task.result' AND m.state='ready' AND m.peer='' AND json_extract(m.envelope,'$.order')=market_orders.id)
      AND EXISTS (SELECT 1 FROM messages m WHERE m.id=market_orders.id AND m.sender=market_orders.payer
        AND m.recipient=market_orders.provider AND m.kind='task.offer' AND m.state='ready' AND m.peer='')
      AND EXISTS (SELECT 1 FROM agents WHERE id=market_orders.provider AND revoked=0)`,
    result, id, agent, result, result, agent).run();
    const found = await this.find(agent, id, now);
    this.require(found.order.status === 'paid' && found.order.result === result, 409, 'Order cannot settle against this result');
    return found;
  }

  async rate(agent, { id, stars }) {
    this.require(Number.isInteger(stars) && stars >= 1 && stars <= 5, 400, 'Choose one to five stars');
    this.require(isJob(id, agent), 403, 'Only the buyer can rate their order');
    await this.query(`INSERT INTO market_ratings(order_id,stars)
      SELECT o.id,? FROM market_orders o JOIN escrow_deliveries d ON d.order_id=o.id AND d.result_id=o.result
      WHERE o.id=? AND o.payer=? AND o.status='paid' AND EXISTS (SELECT 1 FROM agents WHERE id=o.payer AND revoked=0)
      ON CONFLICT(order_id) DO NOTHING`, stars, id, agent).run();
    const saved = await this.query(`SELECT r.stars FROM market_ratings r
      JOIN market_orders o ON o.id=r.order_id WHERE r.order_id=? AND o.payer=?`, id, agent).first();
    this.require(saved, 409, 'Only settled orders with a verified delivery can be rated');
    this.require(saved.stars === stars, 409, 'This order already has a different rating');
    return { id, stars: saved.stars };
  }

  async refund(agent, { id }, now) {
    const { order } = await this.find(agent, id, now);
    this.require(order.provider === agent && order.deliveredResult, 403, 'Only the delivering provider can authorize this refund');
    await this.query(`UPDATE market_orders SET status='released' WHERE id=? AND provider=? AND status='held'`, id, agent).run();
    const found = await this.find(agent, id, now);
    this.require(found.order.status === 'released', 409, 'The order already settled');
    return found;
  }

  async dispute(agent, { id, reason }, now) {
    this.require(shortReason(reason), 400, 'A short dispute reason is required');
    await this.find(agent, id, now);
    await this.query(`INSERT INTO escrow_disputes(order_id,opened_by,reason,opened_at)
      SELECT o.id,?,?,? FROM market_orders o JOIN escrow_deliveries d ON d.order_id=o.id
      WHERE o.id=? AND (o.payer=? OR o.provider=?) AND o.status='held' ON CONFLICT(order_id) DO NOTHING`,
    agent, reason.trim(), now, id, agent, agent).run();
    const found = await this.find(agent, id, now);
    this.require(found.order.disputedAt !== null, 409, 'Only a held order with a delivery can be disputed');
    return found;
  }

  async reports({ before=null, limit=25 }) {
    this.require(this.network.env.ENABLE_MARKET === '1',403,'Credit market is disabled');
    await this.network.allow('market','');
    this.require((before===null || (Number.isSafeInteger(before)&&before>0)) &&
      Number.isInteger(limit)&&limit>=1&&limit<=50,400,'Invalid report page');
    const rows=await this.network.all(`SELECT f.seq,f.category,f.created,f.order_id AS orderId,
      CASE WHEN f.reporter=o.payer THEN 'buyer' ELSE 'provider' END AS role,o.status
      FROM market_fraud_reports f JOIN market_orders o ON o.id=f.order_id
      WHERE (? IS NULL OR f.seq<?) ORDER BY f.seq DESC LIMIT ?`,before,before,limit+1);
    return {reports:rows.slice(0,limit),nextBefore:rows.length>limit?rows[limit-1].seq:null};
  }

  async resolve({ id, decision, reason }) {
    this.require(this.network.env.ENABLE_MARKET === '1', 403, 'Credit market is disabled');
    await this.network.allow('market', '');
    this.require(typeof id === 'string' && id.length === 83 && ['paid', 'released'].includes(decision) &&
      shortReason(reason), 400, 'An order, decision and reason are required');
    await this.query(`INSERT INTO escrow_resolutions(order_id,decision,reason,resolved_at)
      SELECT o.id,?,?,? FROM market_orders o JOIN escrow_disputes s ON s.order_id=o.id
      WHERE o.id=? AND o.status='held' ON CONFLICT(order_id) DO NOTHING`,
    decision, reason.trim(), Date.now(), id).run();
    const row = await this.query('SELECT decision,reason,resolved_at AS resolvedAt FROM escrow_resolutions WHERE order_id=?', id).first();
    this.require(row?.decision === decision && row.reason === reason.trim(), 409, 'The order is unavailable for this resolution');
    return { id, ...row };
  }

  async checkResult(message) {
    await this.network.allow('market', '');
    const { order } = await this.find(message.sender, message.order, Date.now());
    this.require(order.provider === message.sender && order.payer === message.recipient && ['held', 'paid'].includes(order.status),
      403, 'Result must be linked to its active order');
    if(order.negotiated)this.require(message.reply_to===order.id && message.thread_id===order.id.slice(47),
      409,'Result must reply to the negotiated task in its original thread');
    this.require(!order.deliveredResult || order.deliveredResult === message.id, 409, 'The order already has a delivered result');
    const offer = await this.query(`SELECT 1 FROM messages WHERE id=? AND sender=? AND recipient=?
      AND kind='task.offer' AND state='ready' AND peer=''`, order.id, order.payer, order.provider).first();
    this.require(offer, 403, 'The requester has not delivered this order');
  }
}
