import { Decrypter, Encrypter, generateHybridIdentity, identityToRecipient } from 'age-encryption';
import { base64, bytes as unbase64, encodeText, agentId, isAgent, isUuid, sign, verify } from '../lib/protocol.mjs';

export const suite = 'agentnet-age-mlkem768x25519/1';
export const strictSuite = 'agentnet-age-mlkem768x25519-mldsa65/1';
const lifetime = 120_000;
export const maxTextBytes = 2048;
const digest = async raw => base64(await crypto.subtle.digest('SHA-256',raw));
const terms = o => [o.suite, o.challenge, o.sender, o.receiver, o.expires, o.key];
const payloadTerms = async (o, raw) => [...terms(o), 'payload', await digest(raw)];
const requestTerms = req => [strictSuite, 'request', req.challenge, req.sender, req.receiver, req.expires];
const activeSuite = auth => auth ? strictSuite : suite;

async function signed(identity, transcript, auth) {
  const signature = await sign(identity, transcript);
  return {signature, ...(auth && {pqSignature:auth.sign(transcript, signature)})};
}

async function authentic(pub, transcript, message, auth) {
  return await verify(pub, message.signature, transcript) &&
    (!auth || auth.verify(transcript, message.signature, message.pqSignature));
}

// Each strict-mode signature and its matching message fit in ordinary v1 text envelopes.
// The transcript binds the ciphertext/offer and the classical signature to the detached signature.
export function quantumFrames(body) {
  if (body.suite !== strictSuite || !['payload','offer'].includes(body.type)) return [body];
  const {pqSignature, ...main} = body;
  return [main, {suite:strictSuite, type:body.type + '-signature', challenge:body.challenge, pqSignature}];
}

export async function requestPinnedMessage(sender, receiverPub, auth) {
  if (!auth) throw new Error('Pinned ML-DSA authentication required');
  const req = {suite:strictSuite, type:'request', challenge:crypto.randomUUID(), sender:sender.id, receiver:agentId(receiverPub),
    expires:Date.now() + lifetime};
  return {...req, ...await signed(sender.identity, requestTerms(req), auth)};
}

async function confirmationTerms(challenge, sender, receiver, payload, auth) {
  return [activeSuite(auth), 'received', challenge, sender, receiver, payload.signature,
    ...(auth ? [await digest(unbase64(payload.pqSignature))] : [])];
}

export async function confirmQuantumMessage(receiver, senderPub, payload, auth) {
  if (payload?.suite !== activeSuite(auth) || !isUuid(payload.challenge)) throw new Error('Invalid confirmation payload');
  return {suite:payload.suite, type:'received', challenge:payload.challenge, ...await signed(receiver.identity,
    await confirmationTerms(payload.challenge, agentId(senderPub), receiver.id, payload, auth), auth)};
}

export async function verifyQuantumConfirmation(sender, receiverPub, payload, ack, auth) {
  return ack?.suite === activeSuite(auth) && ack.type === 'received' && ack.challenge === payload.challenge &&
    authentic(receiverPub, await confirmationTerms(payload.challenge, sender.id, agentId(receiverPub), payload, auth), ack, auth);
}

// The requester retains this challenge until its chosen peer returns an offer.
export function requestQuantumMessage() {
  return { suite, type: 'request', challenge: crypto.randomUUID() };
}

// One short-lived recipient key per message. The private seed stays inside this closure.
export async function offerQuantumMessage(receiver, senderPub, request, auth) {
  if (request?.suite !== activeSuite(auth) || request.type !== 'request' || !isUuid(request.challenge)) throw new Error('Invalid quantum request');
  const sender = agentId(senderPub);
  if (!isAgent(sender)) throw new Error('Invalid sender');
  if (auth && (request.sender !== sender || request.receiver !== receiver.id || !Number.isSafeInteger(request.expires) ||
      request.expires <= Date.now() || request.expires > Date.now() + lifetime + 15_000 ||
      !await authentic(senderPub, requestTerms(request), request, auth))) throw new Error('Invalid pinned sender request');
  let seed = await generateHybridIdentity();
  const offer = { suite:request.suite, type: 'offer', challenge: request.challenge, sender, receiver: receiver.id,
    expires: Date.now() + lifetime, key: await identityToRecipient(seed) };
  Object.assign(offer, await signed(receiver.identity, terms(offer), auth));
  let busy = false;
  return { offer, async open(body) {
    if (!seed || busy || Date.now() >= offer.expires) throw new Error('Quantum offer unavailable or expired');
    if (body?.suite !== offer.suite || body.type !== 'payload' || body.challenge !== offer.challenge ||
        typeof body.data !== 'string' || !/^[A-Za-z0-9_-]{1,6600}$/.test(body.data)) throw new Error('Invalid quantum payload');
    busy = true;
    try {
      const raw = unbase64(body.data);
      if (base64(raw) !== body.data || !await authentic(senderPub, await payloadTerms(offer, raw), body, auth)) {
        throw new Error('Invalid quantum payload signature');
      }
      const decrypt = new Decrypter();
      decrypt.addIdentity(seed);
      const bytes = await decrypt.decrypt(raw);
      if (bytes.length > maxTextBytes) throw new Error('Quantum message exceeds 2048 UTF-8 bytes');
      const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
      seed = undefined;
      return text;
    } finally { busy = false; }
  } };
}

export async function encryptQuantumMessage(sender, receiverPub, request, offer, text, auth) {
  if (request?.suite !== activeSuite(auth) || request.type !== 'request' || !isUuid(request.challenge) ||
      (auth && (request.sender !== sender.id || request.receiver !== agentId(receiverPub))) ||
      offer?.suite !== activeSuite(auth) || offer.type !== 'offer' || offer.challenge !== request.challenge ||
      offer.sender !== sender.id || offer.receiver !== agentId(receiverPub) ||
      !Number.isSafeInteger(offer.expires) || offer.expires <= Date.now() || offer.expires > Date.now() + lifetime + 15_000 ||
      typeof offer.key !== 'string' || offer.key.length !== 1959 || !offer.key.startsWith('age1pq1') ||
      !await authentic(receiverPub, terms(offer), offer, auth)) throw new Error('An authenticated current hybrid recipient is required');
  if (typeof text !== 'string' || encodeText(text).length > maxTextBytes) throw new Error('Quantum message exceeds 2048 UTF-8 bytes');
  const encrypt = new Encrypter();
  encrypt.addRecipient(offer.key);
  const raw = await encrypt.encrypt(text);
  return {suite:offer.suite, type:'payload', challenge:request.challenge, data:base64(raw),
    ...await signed(sender.identity, await payloadTerms(offer, raw), auth)};
}
