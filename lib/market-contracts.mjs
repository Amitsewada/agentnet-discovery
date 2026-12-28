import {isAgent,isSlug,isUuid,sign,verify} from './protocol.mjs';

const amount=n=>Number.isInteger(n)&&n>=1&&n<=9;
const duration=n=>Number.isInteger(n)&&n>=1&&n<=900;
const orderId=id=>typeof id==='string'&&id.length===83&&isAgent(id.slice(0,46))&&
  id[46]==='.'&&isUuid(id.slice(47));
const terms=(node,q)=>['agentnet-service-quote/1',node,'service-credit',q.id,q.payer,q.provider,
  q.skill,q.revision,q.requestedPrice,q.requestedSeconds,q.expires,q.answer,q.price,q.seconds,q.answeredAt];
export async function verifyServiceQuote(q,pin){
  return !!(q&&pin&&isSlug(pin.node)&&orderId(q.id)&&q.id.startsWith(q.payer+'.')&&
    isAgent(q.provider)&&q.payer!==q.provider&&q.answer==='quoted'&&amount(q.price)&&duration(q.seconds)&&
    typeof q.signature==='string'&&await verify(pin.pub,q.signature,terms(pin.node,q)));
}
const fields=`n.id,n.payer,n.provider,n.skill,n.revision,n.requested_price AS requestedPrice,
  n.requested_seconds AS requestedSeconds,n.expires,n.answer,n.price,n.seconds,n.answered_at AS answeredAt,
  EXISTS(SELECT 1 FROM market_orders o WHERE o.id=n.id) AS booked`;

// Signed requests enter here only after enrollment, replay and policy checks.
// A quote is one response to a buyer request. Booking is a distinct buyer action.
export async function contracts(m,actor,action,args,now){
  const {id,provider,skill,revision,price,seconds,decision}=args;
  const q=m.query.bind(m),check=m.require,net=m.network;
  if(action==='market.quotes'){
    const rows=await net.all(`SELECT ${fields} FROM market_negotiations n
      WHERE (payer=? OR provider=?) AND expires>? AND NOT EXISTS
      (SELECT 1 FROM market_orders o WHERE o.id=n.id) ORDER BY n.created DESC,n.id LIMIT 64`,actor,actor,now);
    return {quotes:rows};
  }
  if(action==='market.reviews'){
    check(isAgent(provider)&&isSlug(skill),400,'Choose a provider and skill');
    const reviews=await net.all(`SELECT r.tag,s.stars,count(*) AS total FROM market_reviews r
      JOIN market_ratings s ON s.order_id=r.order_id JOIN market_orders o ON o.id=s.order_id
      WHERE o.provider=? AND o.skill=? AND o.status='paid' GROUP BY r.tag,s.stars ORDER BY r.tag,s.stars`,provider,skill);
    return {reviews};
  }
  check(orderId(id),400,'Invalid order ID');
  if(action==='market.report'){
    const {category}=args;
    check(['non-delivery','misrepresentation','abuse','duplicate-charge'].includes(category),400,'Choose a fraud category');
    await q(`INSERT INTO market_fraud_reports(order_id,reporter,category,created)
      SELECT id,?,?,? FROM market_orders WHERE id=? AND (payer=? OR provider=?)
      ON CONFLICT(order_id,reporter) DO NOTHING`,actor,category,now,id,actor,actor).run();
    const report=await q(`SELECT seq,category,created FROM market_fraud_reports
      WHERE order_id=? AND reporter=?`,id,actor).first();
    check(report,404,'Order unavailable');
    check(report.category===category,409,'This participant already submitted a report');
    return {report};
  }
  if(action==='market.review'){
    const {tag}=args;
    check(['as-described','late','incomplete','excellent'].includes(tag),400,'Invalid review tag');
    await q(`INSERT INTO market_reviews(order_id,tag) SELECT o.id,? FROM market_orders o
      JOIN market_ratings s ON s.order_id=o.id WHERE o.id=? AND o.payer=? AND o.status='paid'
      ON CONFLICT(order_id) DO NOTHING`,tag,id,actor).run();
    const saved=await q('SELECT tag FROM market_reviews WHERE order_id=? AND ?=substr(order_id,1,46)',id,actor).first();
    check(saved&&saved.tag===tag,409,'A verified rating is required and the review is immutable');
    return {id,tag};
  }
  if(action==='market.requestQuote'){
    check(id.startsWith(actor+'.')&&isAgent(provider)&&provider!==actor&&isSlug(skill)&&
      Number.isSafeInteger(revision)&&revision>=1&&amount(price)&&duration(seconds),400,'Invalid requested terms');
    await net.db.batch([
      q(`DELETE FROM market_negotiations WHERE id IN (SELECT n.id FROM market_negotiations n
        WHERE expires<? AND NOT EXISTS(SELECT 1 FROM market_orders o WHERE o.id=n.id)
        ORDER BY expires LIMIT 32)`,now-86400000),
      q(`INSERT INTO market_negotiations(id,payer,provider,skill,revision,requested_price,requested_seconds,created,expires)
        SELECT ?,?,?,?,?,?,?,?,? FROM market_listing_terms l JOIN agents a ON a.id=l.provider
        WHERE l.provider=? AND l.skill=? AND l.revision=? AND l.price>0 AND a.revoked=0
        AND json_extract(a.card,'$.expires')>? AND a.seen>?
        AND NOT EXISTS(SELECT 1 FROM market_orders WHERE id=?)
        AND NOT EXISTS(SELECT 1 FROM messages WHERE id=?)
        AND (SELECT count(*) FROM market_negotiations WHERE payer=? AND expires>?)<16
        AND (SELECT count(*) FROM market_negotiations WHERE provider=? AND expires>?)<48
        ON CONFLICT(id) DO NOTHING`,id,actor,provider,skill,revision,price,seconds,now,now+300000,
        provider,skill,revision,now,now-120000,id,id,actor,now,provider,now)
    ]);
  }
  if(action==='market.respondQuote'){
    check(decision==='declined'?price===undefined&&seconds===undefined:
      decision==='quoted'&&amount(price)&&duration(seconds),400,'Supply a price and service time or decline');
    await q(`UPDATE market_negotiations SET answer=?,price=?,seconds=?,answered_at=?
      WHERE id=? AND provider=? AND answer IS NULL AND expires>?
      AND EXISTS(SELECT 1 FROM market_listing_terms l WHERE l.provider=market_negotiations.provider
        AND l.skill=market_negotiations.skill AND l.revision=market_negotiations.revision
        AND l.price>=? AND l.price>0)`,decision,price??null,seconds??null,now,id,actor,now,price??0).run();
  }
  const quote=await q(`SELECT ${fields} FROM market_negotiations n WHERE id=? AND (payer=? OR provider=?)`,id,actor,actor).first();
  check(quote,action==='market.requestQuote'?409:404,'Quote unavailable or listing changed');
  if(action==='market.requestQuote')check(quote.payer===actor&&quote.provider===provider&&quote.skill===skill&&
    quote.revision===revision&&quote.requestedPrice===price&&quote.requestedSeconds===seconds,409,'Different request for this ID');
  if(action==='market.respondQuote')check(quote.provider===actor&&quote.answer===decision&&
    quote.price===(price??null)&&quote.seconds===(seconds??null),409,'Unable to change these terms');
  const issuer=net.signed?.settings.identity;
  if(issuer&&quote.answer==='quoted')quote.signature=await sign(issuer,terms(net.node,quote));
  return {quote};
}
