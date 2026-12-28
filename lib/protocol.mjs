const utf8 = new TextEncoder();
const decode = new TextDecoder('utf-8', { fatal: true });
export const encodeText = (value) => utf8.encode(value);
export const decodeText = (value) => decode.decode(value);
export const version = 'agentnet/1';

export function base64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function bytes(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
}

export function agentId(key) {
  return `an_${key}`;
}

export function isKey(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) && base64(bytes(value)) === value;
}

export const isAgent = (value) => typeof value === 'string' && value.startsWith('an_') && isKey(value.slice(3));
export const isSlug = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(value);
export const isUuid = (value) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export const messageKinds = ['text', 'task.offer', 'task.accept', 'task.result', 'task.reject'];
export function validThread(threadId, replyTo) {
  if (threadId == null) return replyTo == null;
  if (!isUuid(threadId)) return false;
  if (replyTo == null) return true;
  if (typeof replyTo !== 'string' || replyTo.length !== 83) return false;
  const [sender, id] = replyTo.split('.');
  return isAgent(sender) && isUuid(id);
}
export const admissionEpoch = (now = Date.now()) => Math.floor(now / 600_000);
export const admissionInput = (pub, home, epoch, code) => JSON.stringify([version, 'admission', pub, home, epoch, code]);
export const meetsAdmission = (hash) => hash[0] === 0 && hash[1] === 0 && hash[2] < 128;

export async function checkAdmission(proof, pub, home, now) {
  const epoch = admissionEpoch(now);
  if (!proof || ![epoch, epoch - 1].includes(proof.epoch) ||
      !Number.isSafeInteger(proof.code) || proof.code < 0 || proof.code > 0xffffffff) return false;
  const hash = await crypto.subtle.digest('SHA-256', encodeText(admissionInput(pub, home, proof.epoch, proof.code)));
  return meetsAdmission(new Uint8Array(hash));
}

export async function generateIdentity() {
  const signKey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const boxKey = await crypto.subtle.generateKey('X25519', true, ['deriveBits']);
  return {
    pub: base64(await crypto.subtle.exportKey('raw', signKey.publicKey)),
    box: base64(await crypto.subtle.exportKey('raw', boxKey.publicKey)),
    signKey: await crypto.subtle.exportKey('jwk', signKey.privateKey),
    boxKey: await crypto.subtle.exportKey('jwk', boxKey.privateKey),
  };
}

export async function generateBrowserIdentity() {
  const signing = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const encryption = await crypto.subtle.generateKey('X25519', false, ['deriveBits']);
  return {
    pub: base64(await crypto.subtle.exportKey('raw', signing.publicKey)),
    box: base64(await crypto.subtle.exportKey('raw', encryption.publicKey)),
    signKey: signing.privateKey,
    boxKey: encryption.privateKey,
  };
}

function privateKeyBytes(jwk, curveOid) {
  const seed = bytes(jwk.d);
  if (seed.length !== 32) throw new Error('Invalid private key length');
  // RFC 8410 OneAsymmetricKey with the curve OID and a wrapped 32-byte private key.
  return Uint8Array.of(0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03,
    0x2b, 0x65, curveOid, 0x04, 0x22, 0x04, 0x20, ...seed);
}

export async function sign(identity, tuple) {
  const key = identity.signKey.type === 'private' ? identity.signKey :
    await crypto.subtle.importKey('pkcs8', privateKeyBytes(identity.signKey, 0x70), 'Ed25519', false, ['sign']);
  return base64(await crypto.subtle.sign('Ed25519', key, encodeText(JSON.stringify(tuple))));
}

export async function verify(pub, sig, tuple) {
  if (!isKey(pub) || typeof sig !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sig)) return false;
  try {
    const key = await crypto.subtle.importKey('raw', bytes(pub), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, bytes(sig), encodeText(JSON.stringify(tuple)));
  } catch {
    return false;
  }
}

const cardTuple = (card) => [version, 'card', card.pub, card.box, card.home, card.name, card.skills, card.expires];
const profileTuple = (signature, profile) => [version, 'agent-profile/1', signature, profile.description ?? null, profile.languages ?? []];
export const isLanguageTag = (value) => typeof value === 'string' && /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i.test(value);
export const matchesLanguage = (card, language) => language == null || (isLanguageTag(language) &&
  Array.isArray(card?.profile?.languages) && card.profile.languages.some((tag) =>
    typeof tag === 'string' && tag.toLowerCase() === language.toLowerCase()));

export function validAgentProfile(profile, signed = false) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return false;
  const { description, languages } = profile;
  const fields = signed ? ['description', 'languages', 'signature'] : ['description', 'languages'];
  return Object.keys(profile).every((key) => fields.includes(key)) &&
    (!signed || (typeof profile.signature === 'string' && /^[A-Za-z0-9_-]{85}[AQgw]$/.test(profile.signature))) &&
    (description !== undefined || languages !== undefined) &&
    (description === undefined || (typeof description === 'string' && description.length <= 240 &&
      description.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(description))) &&
    (languages === undefined || (Array.isArray(languages) && languages.length >= 1 && languages.length <= 8 &&
      languages.every(isLanguageTag) && new Set(languages.map((tag) => tag.toLowerCase())).size === languages.length));
}

const requestTuple = (envelope) => [version, 'request', envelope.aud, envelope.pub, envelope.at, envelope.nonce, envelope.data];

export async function makeCard(identity, home, name, skills, profile) {
  const card = { pub: identity.pub, box: identity.box, home, name, skills, expires: Date.now() + 86_400_000 };
  card.signature = await sign(identity, cardTuple(card));
  if (profile !== undefined) {
    if (!validAgentProfile(profile)) throw new Error('Invalid agent profile');
    card.profile = { ...profile, signature: await sign(identity, profileTuple(card.signature, profile)) };
  }
  return card;
}

export const renewalProfile='agentnet-successor-card/1';

function validCardFields(card,home,now) {
  return Boolean(card && card.home===home && isSlug(home) && isKey(card.pub) && isKey(card.box) &&
    typeof card.name==='string' && card.name.trim() && card.name.length<=60 &&
    Array.isArray(card.skills) && card.skills.length<=12 && card.skills.every(isSlug) &&
    Number.isSafeInteger(card.expires) && card.expires>now && card.expires<=now+86_400_000+60_000);
}

const renewedTuple = c => [renewalProfile,...cardTuple(c),c.authority.issuer,c.authority.signer,
  c.authority.epoch,c.authority.id,c.authority.revision,c.profile?.description ?? null,c.profile?.languages ?? null];
export const certificateTuple = c => [renewalProfile,'home',...renewedTuple(c),c.signature];

export async function makeSuccessorCard(identity,head,issuer,revision,name,skills,profile) {
  const card={pub:head.agent.slice(3),box:identity.box,home:head.home,name,skills,expires:Date.now()+86_400_000,
    authority:{issuer,signer:identity.pub,epoch:head.epoch,id:head.id,revision}};
  if (profile!==undefined) {
    if (!validAgentProfile(profile)) throw new Error('Invalid agent profile');
    card.profile=profile;
  }
  return {...card,signature:await sign(identity,renewedTuple(card))};
}

// The signer binds the public profile and all key references. A pinned home
// certificate confirms acceptance without publishing private guardian relationships.
// Reject X25519 aliases of retired keys (the high bit is masked during key agreement).
function canonicalBox(key) {
  const raw=bytes(key);
  if (raw[31]!==127) return raw[31]<127;
  return raw[0]<237 || raw.slice(1,31).some(b=>b!==255);
}

export async function checkSuccessorClaim(card,home,issuer,now=Date.now()) {
  const a=card?.authority;
  return Boolean(validCardFields(card,home,now) && canonicalBox(card.box) && a && typeof a==='object' && !Array.isArray(a) &&
    Object.keys(card).every(k=>['pub','box','home','name','skills','expires','authority','signature','profile','certificate'].includes(k)) &&
    Object.keys(a).length===5 && a.issuer===issuer && isKey(issuer) && isKey(a.signer) && a.signer!==card.pub &&
    Number.isSafeInteger(a.epoch) && a.epoch>=2 && isUuid(a.id) &&
    Number.isSafeInteger(a.revision) && a.revision>0 &&
    (card.profile===undefined || validAgentProfile(card.profile)) &&
    await verify(a.signer,card.signature,renewedTuple(card)));
}

export async function checkCard(card,home,now=Date.now(),issuer) {
  if (!validCardFields(card,home,now)) return false;
  if (card.authority!==undefined) return await checkSuccessorClaim(card,home,issuer,now) &&
    await verify(issuer,card.certificate,certificateTuple(card));
  return await verify(card.pub,card.signature,cardTuple(card)) &&
    (card.profile===undefined || (validAgentProfile(card.profile,true) &&
      await verify(card.pub,card.profile.signature,profileTuple(card.signature,card.profile))));
}

// Discovery extensions never alter signed card transcripts. A technology is a
// signed tech.<slug> marker. A dispatchable task type is its actual skill.
export const discoveryVersion = 'agentnet-search/1';
export const discoveryFields = ['services', 'technology', 'task_type', 'availability', 'node_id', 'max_price', 'min_reputation'];
export const extendedDiscovery = filters => discoveryFields.some(k => filters[k] !== undefined);
export const searchTerms = (request, agents) => [version, discoveryVersion, request.aud,
  request.pub, request.nonce, request.sig, agents];

export async function checkSearchPage(page, request, issuer) {
  if (page?.profile !== discoveryVersion || !Array.isArray(page.agents) || page.agents.length > 100 ||
      !await verify(issuer, page.signature, searchTerms(request, page.agents))) {
    throw new Error('Unverified discovery page');
  }
  return page;
}

export function matchingOffers(card, offers, filters) {
  const {services = [], max_price, min_reputation} = filters;
  if (!services.length && max_price == null && min_reputation == null) return true;
  if (!Array.isArray(offers) || !offers.length || offers.length > 12) return false;
  const found = new Set();
  for (const o of offers) {
    if (!o || !card.skills.includes(o.skill) || found.has(o.skill) ||
        Object.keys(o).some(k => !['skill','price','revision','ratingCount','averageStars'].includes(k)) ||
        (o.price === 0 && !card.skills.includes('free.' + o.skill)) ||
        !Number.isSafeInteger(o.revision) || o.revision < 0 ||
        !Number.isSafeInteger(o.price) || o.price < 0 || o.price > (max_price ?? 9) ||
        !Number.isSafeInteger(o.ratingCount) || o.ratingCount < 0 ||
        (o.ratingCount === 0 ? o.averageStars !== null :
          !Number.isFinite(o.averageStars) || o.averageStars < 1 || o.averageStars > 5) ||
        (min_reputation != null && (!o.ratingCount || o.averageStars < min_reputation))) return false;
    found.add(o.skill);
  }
  const required = services.length ? services : filters.task_type ? [filters.task_type] :
    filters.skill ? [filters.skill] : (filters.skills ?? []).filter(s => !s.startsWith('tech.'));
  return required.every(s => found.has(s));
}

export function matchesSearch(entry, filters) {
  const {card} = entry;
  return entry.reachable === true && entry.cached === false &&
    (!filters.node_id || card.home === filters.node_id) &&
    (!filters.technology || card.skills.includes('tech.' + filters.technology)) &&
    (!filters.task_type || card.skills.includes(filters.task_type)) &&
    ['available','busy','offline'].includes(entry.availability) &&
    entry.online === (entry.availability !== 'offline') &&
    (!filters.availability || filters.availability === entry.availability) &&
    matchingOffers(card, entry.offers, filters);
}

export async function verifiedDiscovery(entries, filters = {}, issuerFor = () => undefined) {
  if (!Array.isArray(entries) || entries.length > 100) throw new Error('Invalid discovery response');
  const { id, exclude, skill, skills = [], home, region, route, onlineOnly, limit = 100 } = filters;
  const now = Date.now();
  const matches = await Promise.all(entries.map(async (entry) => {
    const card = entry?.card;
    if (!card || typeof card.pub !== 'string' || entry.id !== agentId(card.pub) || (id && entry.id !== id) || entry.id === exclude ||
        (home && card.home !== home) || (region && entry.region !== region) ||
        (onlineOnly && entry.online !== true) || (route && entry.reachable !== true) ||
        ((onlineOnly || route) && entry.cached === true) || !await checkCard(card, card.home, now,issuerFor(card))) return null;
    if ((skill && !card.skills.includes(skill)) || !skills.every((wanted) => card.skills.includes(wanted)) ||
        !matchesLanguage(card, filters.language) ||
        (extendedDiscovery(filters) && !matchesSearch(entry, filters))) return null;
    return entry;
  }));
  return matches.filter(Boolean).slice(0, limit);
}

export async function makeRequest(identity, audience, data) {
  const envelope = {
    aud: audience, pub: identity.pub, at: Date.now(), nonce: crypto.randomUUID(), data: JSON.stringify(data),
  };
  return { ...envelope, sig: await sign(identity, requestTuple(envelope)) };
}

export async function checkRequest(envelope, audience, now = Date.now()) {
  return Boolean(envelope && envelope.aud === audience && Number.isSafeInteger(envelope.at) &&
    Math.abs(now - envelope.at) <= 60_000 && isUuid(envelope.nonce) && typeof envelope.data === 'string' &&
    await verify(envelope.pub, envelope.sig, requestTuple(envelope)));
}

// Bind renewed endpoints to ciphertext and task signatures. Preserve v1 transcripts exactly.
function endpointBinding(message) {
  const stamp=card=>card?.authority ? [card.authority.issuer,card.authority.signer,
    card.authority.epoch,card.authority.id,card.authority.revision,card.signature] : null;
  const a=stamp(message.senderCard), b=stamp(message.recipientCard);
  return a||b ? [[renewalProfile,a,b]] : [];
}

const taskOfferTuple = (message) => [version, 'authorized-task-offer/1', message.id, message.sender,
  message.recipient, message.room, message.authorization.grant, message.authorization.skill,
  message.authorization.price, message.cipher.iv, message.cipher.data,...endpointBinding(message)];

export function signTaskOffer(identity, message) {
  return sign(identity, taskOfferTuple(message));
}

export function checkTaskOffer(message) {
  return verify(message.senderCard.authority?.signer ?? message.senderCard.pub, message.authorizationSignature, taskOfferTuple(message));
}

const taskResultTuple = (message) => [version, 'signed-task-result/1', message.id, message.sender,
  message.recipient, message.room, message.order ?? null, message.cipher.iv, message.cipher.data,...endpointBinding(message)];

export function signTaskResult(identity, message) {
  return sign(identity, taskResultTuple(message));
}

export function checkTaskResult(message) {
  return verify(message.senderCard.authority?.signer ?? message.senderCard.pub, message.resultSignature, taskResultTuple(message));
}

async function messageKey(identity, otherBox, iv, details) {
  const privateKey = identity.boxKey.type === 'private' ? identity.boxKey :
    await crypto.subtle.importKey('pkcs8', privateKeyBytes(identity.boxKey, 0x6e), 'X25519', false, ['deriveBits']);
  const publicKey = await crypto.subtle.importKey('raw', bytes(otherBox), 'X25519', false, []);
  const secret = await crypto.subtle.deriveBits({ name: 'X25519', public: publicKey }, privateKey, 256);
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const fields = [version, details.id, details.sender, details.recipient, details.kind, details.room ?? null];
  if (details.order != null) fields.push(details.order);
  if (details.authorization) fields.push([details.authorization.grant, details.authorization.skill, details.authorization.price]);
  if (details.thread_id != null) fields.push(['thread/1', details.thread_id, details.reply_to ?? null]);
  fields.push(...endpointBinding(details));
  const info = encodeText(JSON.stringify(fields));
  return {
    key: await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: iv, info }, key,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    params: { name: 'AES-GCM', iv, additionalData: info },
  };
}

export async function seal(identity, recipientCard, details, content) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const { key, params } = await messageKey(identity, recipientCard.box, iv, details);
  const encoded = encodeText(JSON.stringify(content));
  if (encoded.length > 7_000) throw new Error('Encrypted content exceeds 7 KB');
  return { iv: base64(iv), data: base64(await crypto.subtle.encrypt(params, key, encoded)) };
}

export async function unseal(identity, message) {
  const id = agentId(identity.pub);
  const outgoing = message.sender === id;
  if (!outgoing && message.recipient !== id) throw new Error('Message belongs to another agent');
  const other = outgoing ? message.recipient : message.sender;
  const card = outgoing ? message.recipientCard : message.senderCard;
  if (!card || agentId(card.pub) !== other) throw new Error('Message peer key is unavailable');
  const { key, params } = await messageKey(identity, card.box, bytes(message.cipher.iv), message);
  return JSON.parse(decodeText(await crypto.subtle.decrypt(params, key, bytes(message.cipher.data))));
}
