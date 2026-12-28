import { discoveryFields, extendedDiscovery, isSlug } from './protocol.mjs';

const fields = new Set(['id','home','region','language','limit','route','skill','skills','exclude','onlineOnly',...discoveryFields]);

// Validate once before SQL and again at every receiving home. Forward only
// normalized public predicates. Neither audience nor endpoint comes from a query.
export function extendSearch(input, base, require) {
  require(Object.keys(input).every(key => fields.has(key)), 400, 'Unknown discovery filter');
  if (!extendedDiscovery(input)) return base;
  const { services = [], availability, technology, task_type, max_price, min_reputation, node_id } = input;
  require((node_id === undefined || (isSlug(node_id) && (!base.home || base.home === node_id))) &&
    (technology === undefined || (isSlug(technology) && technology.length <= 35)) &&
    (task_type === undefined || isSlug(task_type)) &&
    (availability === undefined || ['available','busy','offline'].includes(availability)) &&
    !(availability === 'offline' && base.onlineOnly) &&
    Array.isArray(services) && services.length <= 8 && services.every(isSlug) &&
    (input.services === undefined || services.length > 0) && services.length === new Set(services).size &&
    (!services.length || !task_type || services.includes(task_type)) &&
    (max_price === undefined || (Number.isSafeInteger(max_price) && max_price >= 0 && max_price <= 9)) &&
    (min_reputation === undefined || (Number.isFinite(min_reputation) && min_reputation >= 0 && min_reputation <= 5)),
    400, 'Invalid extended discovery filter');
  const market = Boolean(services.length || max_price !== undefined || min_reputation !== undefined);
  const wanted = services.length ? services : task_type ? [task_type] : input.skill ? [input.skill] :
    base.skills.filter(s => !s.startsWith('tech.'));
  const skills = [...new Set([...base.skills, ...services, ...(technology ? ['tech.' + technology] : []),
    ...(task_type ? [task_type] : [])])];
  require(skills.length <= 12, 400, 'Too many combined discovery requirements');
  const route = base.route ?? 'tasks';
  // node_id may be the only extended predicate. Preserve it so the target
  // can validate the signed search profile even for a basic skill lookup.
  const query = Object.fromEntries(Object.entries(input).filter(([k]) => !['home','region','limit'].includes(k)));
  return {...base, home: node_id ?? base.home, skills, route, availability, market, wanted,
    query: {...query, route, limit: 100}, max_price, min_reputation};
}

// Only include offers on the same still-advertised skill. Refuse to infer a
// zero price or a positive rating from missing rows. Filter before LIMIT.
export function searchSql(filters, now, window, managed) {
  let predicates = '', projection = '';
  const args = [], columns = [];
  if (filters.availability) {
    predicates += ` AND (CASE WHEN agents.id IS NOT ? AND agents.seen <= ? THEN 'offline'
      WHEN EXISTS (SELECT 1 FROM agent_busy b WHERE b.agent=agents.id AND b.until_ms>?) THEN 'busy'
      ELSE 'available' END)=?`;
    args.push(managed, now-window, now, filters.availability);
  }
  if (filters.market) {
    // A zero-price publication withdraws a credit listing. Only an explicit
    // signed free.<skill> declaration can offer that skill for zero credits.
    const select = ` FROM json_each(agents.card,'$.skills') s
      LEFT JOIN market_listings m ON m.provider=agents.id AND m.skill=s.value
      LEFT JOIN market_listing_terms t ON t.provider=m.provider AND t.skill=m.skill
      LEFT JOIN market_rating_totals r ON r.provider=m.provider AND r.skill=m.skill
      WHERE (m.price IS NOT NULL OR EXISTS (SELECT 1 FROM json_each(agents.card,'$.skills') marker
        WHERE marker.value='free.'||s.value)) AND coalesce(m.price,0)<=?
      AND (? IS NULL OR (r.rating_count>0 AND 1.0*r.star_sum/r.rating_count>=?))` +
      (filters.wanted.length ? ' AND s.value IN (SELECT value FROM json_each(?))' : '');
    columns.push(filters.max_price ?? 9, filters.min_reputation ?? null, filters.min_reputation ?? null);
    if (filters.wanted.length) columns.push(JSON.stringify(filters.wanted));
    projection = `, (SELECT json_group_array(DISTINCT json_object('skill',s.value,'price',coalesce(m.price,0),
      'revision',coalesce(t.revision,0),'ratingCount',coalesce(r.rating_count,0),
      'averageStars',1.0*r.star_sum/nullif(r.rating_count,0)))${select}) AS offers`;
    predicates += ` AND (SELECT count(DISTINCT s.value)${select})>=?`;
    args.push(...columns, Math.max(1, filters.wanted.length));
  }
  return {projection, columns, predicates, args};
}
