import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { peerTransport } from '../lib/peer-transport.mjs';
import { SignedFederation, readPeerJson } from '../lib/federation.mjs';

test('a direct peer advertisement respects the local directory permission', async t => {
  const [card] = JSON.parse(readFileSync(new URL('./r9-public-cards.json',import.meta.url)));
  t.mock.timers.enable({apis:['Date'],now:card.issued+100});
  const endpoint = card.url;
  const row = {...card,endpoint,card:JSON.stringify(card)};
  const network = {node:'local',peers:new Map(),all:async()=>[row]};
  const peer = {node:row.node,pub:row.pub,url:endpoint,region:'EU'};
  const settings = {regions:['EU'],hosts:[new URL(endpoint).hostname],mounted:[endpoint],trustedNodes:[peer]};
  const fed = new SignedFederation(network,settings,{},assert.ok);
  for (const consent of [false,true,undefined]) {
    peer.directory = consent;
    await fed.load();
    const route = network.peers.get(row.node);
    assert.equal(route.directory,consent !== false);
    assert.equal(route.messages,true);
  }
});

const expected = { address: '2001:4860:4860::8888', family: 6 };
function secureFixture(remoteAddress, authorized = true) {
  const sent = [];
  const transport = peerTransport({
    resolve: async () => [expected],
    request(_url, options, respond) {
      assert.equal(options.rejectUnauthorized, true);
      const req = new EventEmitter();
      req.end = data => {
        sent.push(data);
        respond({statusCode: 204, headers: {}, resume() {}});
      };
      req.destroy = e => req.emit('error', e);
      queueMicrotask(() => {
        const socket = Object.assign(new EventEmitter(), { remoteAddress, authorized });
        req.emit('socket', socket);
        assert.equal(sent.length, 0);
        socket.emit('secureConnect');
      });
      return req;
    },
  });
  return { sent, transport };
}

test('ordinary HTTPS sends only after the TLS socket is authorized and matches the pinned IP', async () => {
  for (const [observed, authorized] of [['2001:4860:4860::8844',true],[undefined,true],[expected.address,false]]) {
    const {transport,sent} = secureFixture(observed, authorized);
    await assert.rejects(transport('https://peer.example/api/federation',{method:'POST',body:'hello'}),{status:451});
    assert.deepEqual(sent, []);
  }
  const {transport,sent} = secureFixture('2001:4860:4860:0:0:0:0:8888');
  assert.equal((await transport('https://peer.example/api/federation',{method:'POST',body:'hello'})).status,204);
  assert.deepEqual(sent,['hello']);
});

function gate(ok, status, message) {
  if (!ok) throw Object.assign(new Error(message),{status});
}

test('federation JSON reads count wire bytes and cancel unusable responses', async () => {
  const body = JSON.stringify('ü'.repeat(262143));
  const encoded = new TextEncoder().encode(body);
  assert.equal(encoded.byteLength, 524288);
  const stream = new ReadableStream({start(c) {c.enqueue(encoded.slice(0,2));c.enqueue(encoded.slice(2));c.close();}});
  assert.equal(await readPeerJson(new Response(stream),gate),JSON.parse(body));
  for (const [status, expectedStatus] of [[200,502],[403,403]]) {
    let cancelled = false;
    const source = new ReadableStream({
      start(c) {c.enqueue(encoded);c.enqueue(Uint8Array.of(32));},
      cancel() {cancelled = true;},
    });
    await assert.rejects(readPeerJson(new Response(source,{status}),gate),{status:expectedStatus});
    assert.equal(cancelled,true);
    assert.equal(source.locked,false);
  }
});
