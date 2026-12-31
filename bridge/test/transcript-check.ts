import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Ari } from '../src/ari.ts';
import type { Runtime } from '../src/call-types.ts';
import { testDataDir } from './test-data.ts';

const dir = testDataDir();
process.env = { DATA_DIR: dir, MCP_TOKEN: 'synthetic-transcript-check', CALL_WEBHOOK_URL: '' };
const { config } = await import('../src/config.ts');
const { createMcpClient, revokeMcpClient, saveAgentLimits } = await import('../src/access-store.ts');
const { closeStore } = await import('../src/store.ts');
const { CallManager } = await import('../src/calls.ts');
const { startMcp } = await import('../src/mcp.ts');
const ari = new EventEmitter() as unknown as Ari;
const calls = new CallManager(ari);
const records = calls['records'];
function fixture(id: string) {
  const rt = { rec: { id, status: 'answered', mode: 'mock', direction: 'outbound', callMode: 'listen',
    createdAt: new Date().toISOString(), transcript: [], aiSeconds: 0, textItems: 0 } } as unknown as Runtime;
  calls.calls.set(id, rt);
  records.save(rt);
  return rt;
}
const a = fixture('call_20000101000000_aaaaaa');
const b = fixture('call_20000101000000_bbbbbb');
const { id } = a.rec;
const waiters = () => records['transcriptWaiters'].get(id)?.size ?? 0;
async function untilWaiting(count: number) {
  const deadline = Date.now() + 2000;
  while (waiters() !== count && Date.now() < deadline) await sleep(5);
  assert.equal(waiters(), count);
}

const seq = calls.eventSeq;
const caller = calls.readTranscript(id, { roles: ['caller'], timeoutMs: 2000 });
const operator = calls.readTranscript(id, { roles: ['operator'], timeoutMs: 2000 });
records.addTranscript(b, 'caller', 'Different call');
records.addTranscript(a, 'event', 'Connected');
assert.equal(waiters(), 2);
records.addTranscript(a, 'operator', 'Synthetic reply');
assert.equal((await operator).next_index, 2);
assert.equal(waiters(), 1);
records.addTranscript(a, 'caller', 'Synthetic prompt');
records.addTranscript(a, 'event', 'Skipped entry');
const first = await caller;
assert.equal(first.timed_out, false);
assert.equal(first.next_index, 4);
assert.deepEqual(first.entries, [a.rec.transcript[2]]);
assert.equal(calls.eventSeq, seq);
assert.equal(waiters(), 0);
const after = calls.readTranscript(id, { roles: ['caller'], sinceIndex: first.next_index, timeoutMs: 25 });
records.addTranscript(a, 'event', 'Another skipped entry');
assert.deepEqual(await after, { call_id: id, status: 'answered', entries: [], next_index: 5, timed_out: true });
assert.equal(waiters(), 0);
assert.deepEqual((await calls.readTranscript(id, { sinceIndex: -1 })).entries, a.rec.transcript.slice(-1));
const end = calls.readTranscript(b.rec.id, { roles: ['operator'], timeoutMs: 2000 });
b.rec.status = 'completed';
records.save(b);
assert.equal((await end).status, 'completed');
calls.calls.delete(b.rec.id);
const saved = await calls.readTranscript(b.rec.id, { sinceIndex: 1, timeoutMs: 2000 });
assert.equal(saved.timed_out, false);
assert.deepEqual(saved.entries, []);

// Ring-first inbound calls initially exist only in call history.
const pending = { ...b.rec, id: 'call_20000101000000_cccccc', status: 'ringing' as const, transcript: [] };
records.persist(pending);
const ring = calls.readTranscript(pending.id, { timeoutMs: 2000 });
assert(records['transcriptWaiters'].has(pending.id));
records.persist({ ...pending, status: 'no_answer' });
assert.equal((await ring).status, 'no_answer');
assert(!records['transcriptWaiters'].has(pending.id));

Object.assign(config, { mcpHost: '127.0.0.1', mcpPort: 0 });
const server = startMcp(calls, ari);
await once(server, 'listening');
const { port } = server.address() as { port: number };
saveAgentLimits(dir, 'synthetic', { waitSeconds: 1 });
const { token, client } = createMcpClient(dir, 'Synthetic reader', ['calls:transcript'], 'synthetic');
async function request(args: object, bearer = token, signal?: AbortSignal) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST', headers: { authorization: 'Bearer ' + bearer, connection: 'close',
      accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_call_transcript', arguments: { call_id: id, ...args } } }),
    signal: signal ?? AbortSignal.timeout(4000),
  });
  assert.equal(response.status, 200);
  return (await response.json()).result;
}
try {
  const readOnly = createMcpClient(dir, 'Synthetic status reader', ['calls:read']);
  assert.equal((await request({}, readOnly.token)).isError, true);
  for (const invalid of [{ roles: [] }, { roles: ['invalid'] }, { timeout_s: -1 }, { call_id: 'unknown' }]) {
    assert.equal((await request(invalid)).isError, true);
  }
  const snapshot = JSON.parse((await request({})).content[0].text);
  assert.deepEqual(snapshot.entries, a.rec.transcript);
  const args = { since_index: snapshot.next_index, timeout_s: 20, roles: ['caller'] };
  const pending = request(args);
  await untilWaiting(1);
  records.addTranscript(a, 'event', 'Excluded');
  records.addTranscript(a, 'caller', 'New prompt');
  const result = JSON.parse((await pending).content[0].text);
  assert.deepEqual(result.entries, [a.rec.transcript.at(-1)]);
  args.since_index = result.next_index;
  // The client wait limit expires before the request timeout.
  assert.equal(JSON.parse((await request(args)).content[0].text).timed_out, true);
  const controller = new AbortController();
  const disconnected = request(args, token, controller.signal);
  await untilWaiting(1);
  controller.abort();
  await assert.rejects(disconnected, { name: 'AbortError' });
  await untilWaiting(0);
  const revoked = request(args);
  await untilWaiting(1);
  assert(revokeMcpClient(dir, client.id));
  await assert.rejects(revoked, TypeError);
  await untilWaiting(0);
} finally {
  server.close();
  await once(server, 'close');
  closeStore();
}
console.log('PASS transcript cursors, scoped waits, cancellation and revocation');
