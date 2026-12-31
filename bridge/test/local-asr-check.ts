// Synthetic PCMU and a loopback fake. No live services, models or credentials.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { decode, tone } from '../src/audio.ts';
import { testDataDir } from './test-data.ts';

process.env = { DATA_DIR: testDataDir(), GROK_MODE: 'mock' };
const { LocalAsr, asrPort, probeAsr } = await import('../src/local-asr.ts');
const signal = AbortSignal.timeout(8000);
const requests: Buffer[] = [];
let health = 'ready';
let respond = (res: ServerResponse) => { res.end('synthetic'); };
const server = createServer(async (req, res) => {
  assert.equal(req.headers.host, '127.0.0.1:' + process.env.COHERE_PORT);
  assert.equal(req.headers.authorization, undefined);
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  if (req.url === '/health') {
    assert.equal(req.method, 'GET');
    return res.end(health);
  }
  assert.equal(req.url, '/transcribe');
  assert.equal(req.method, 'POST');
  assert.equal(req.headers['content-type'], 'audio/x-pcm-s16le-8000');
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  requests.push(Buffer.concat(chunks));
  respond(res);
}).listen(0, '127.0.0.1');
await once(server, 'listening', { signal });
const port = String((server.address() as { port: number }).port);
const silent = Buffer.alloc(4000, 0xff);
const speech = tone(400, 80);
const turn = Buffer.concat([speech, silent]);
const start = 'input_audio_buffer.speech_started';
const stop = 'input_audio_buffer.speech_stopped';
const done = 'conversation.item.input_audio_transcription.completed';
const partial = 'conversation.item.input_audio_transcription.partial';

try {
  for (const value of ['', '0', '1023', '65536', 'localhost:4444', '9999x']) {
    process.env.COHERE_PORT = value;
    assert.equal(asrPort(), undefined);
  }
  process.env.COHERE_PORT = process.env.KOKORO_PORT = port;
  assert.equal(asrPort(), undefined);
  await assert.rejects(new LocalAsr().connect(), /COHERE_PORT/);
  assert.deepEqual(await probeAsr(signal), { state: 'not_configured', latency_ms: null });
  delete process.env.KOKORO_PORT;
  assert.equal((await probeAsr(signal)).state, 'ready');
  health = 'wrong';
  assert.equal((await probeAsr(signal)).state, 'unavailable');
  assert.equal((await probeAsr(AbortSignal.abort())).state, 'unavailable');
  assert.equal(requests.length, 0);

  const asr = new LocalAsr();
  await asr.connect();
  const events: { type: string; item_id: string; transcript?: string }[] = [];
  asr.on('event', event => events.push(event));
  asr.send({ type: 'session.update' });
  assert.equal(events.length, 0);
  await once(asr, 'event', { signal });
  assert.equal(events.shift()?.type, 'session.updated');
  asr.send({ type: 'response.create' });
  asr.appendAudio(silent);
  asr.appendAudio(speech.subarray(0, 320)); // Too short to start.
  asr.appendAudio(silent);
  assert.equal(events.length, 0);

  // Both turns finish before the first HTTP response. Completion must carry
  // the original id, even though the latest speech event has a different id.
  asr.appendAudio(turn.subarray(0, 191));
  asr.appendAudio(turn.subarray(191));
  asr.appendAudio(turn);
  assert.deepEqual(events.map(e => e.type), [start, stop, start, stop]);
  const first = events[0].item_id, second = events[2].item_id;
  assert(first && second && first !== second);
  await once(asr, 'event', { signal });
  await once(asr, 'event', { signal });
  assert.deepEqual(events.map(e => e.item_id), [first, first, second, second, first, second]);
  assert.deepEqual(events.slice(-2).map(e => e.type), [done, done]);
  assert.equal(events.at(-1)?.transcript, 'synthetic');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].length, turn.length * 2);
  const samples = decode(turn);
  for (let i = 0; i < samples.length; i++) assert.equal(requests[1].readInt16LE(i * 2), samples[i]);
  assert.equal(asr.seconds(), 0);
  assert.equal(asr.textItems, 0);

  const long = tone(420, 2000);
  const beforeLong = requests.length;
  for (let i = 0; i < 15; i++) asr.appendAudio(long);
  asr.appendAudio(turn);
  await once(asr, 'event', { signal });
  await once(asr, 'event', { signal });
  assert.equal(requests.at(-2)?.length, 30 * 16000);
  assert.equal(requests.at(-1)?.length, turn.length * 2);
  assert.equal(requests.length, beforeLong + 2);
  assert(asr.open);

  // A stopped media stream must still finish the final utterance.
  asr.appendAudio(speech);
  assert.equal((await once(asr, 'event', { signal }))[0].type, stop);
  assert.equal((await once(asr, 'event', { signal }))[0].type, done);
  asr.close();
  await assert.rejects(asr.connect());

  // Each hypothesis replaces the previous one for the same in-progress turn.
  const rolling = new LocalAsr(true);
  await rolling.connect();
  const rollingRequests = requests.length;
  respond = res => {
    const wordings = ['For existing', 'For bookings, press two', 'For existing bookings, press two.'];
    res.end(wordings[requests.length - rollingRequests - 1]);
  };
  rolling.appendAudio(long.subarray(0, long.length - 160));
  assert.equal(requests.length, rollingRequests);
  rolling.appendAudio(long.subarray(-160));
  const [firstPartial] = await once(rolling, 'event', { signal });
  assert.deepEqual(firstPartial, {
    type: partial, item_id: 'asr-1', transcript: 'For existing',
  });
  const firstSnapshot = requests.at(-1)!;
  assert.equal(firstSnapshot.length, 2 * 16000);
  rolling.appendAudio(long);
  const [revisedPartial] = await once(rolling, 'event', { signal });
  assert.deepEqual(revisedPartial, {
    type: partial, item_id: firstPartial.item_id, transcript: 'For bookings, press two',
  });
  const revisedSnapshot = requests.at(-1)!;
  assert.equal(revisedSnapshot.length, 4 * 16000);
  assert.deepEqual(revisedSnapshot.subarray(0, firstSnapshot.length), firstSnapshot);
  rolling.appendAudio(silent);
  const [final] = await once(rolling, 'event', { signal });
  assert.deepEqual(final, {
    type: done, item_id: firstPartial.item_id, transcript: 'For existing bookings, press two.',
  });
  assert.equal(requests.at(-1)?.length, 4.5 * 16000);
  assert.deepEqual(requests.at(-1)?.subarray(0, revisedSnapshot.length), revisedSnapshot);
  rolling.close();

  // Skip the 4s snapshot while the 2s request is pending. A late response
  // must never produce a partial after the end of the turn.
  const busy = new LocalAsr(true);
  await busy.connect();
  const busyRequests = requests.length;
  const busyEvents: typeof events = [];
  busy.on('event', e => busyEvents.push(e));
  const busyPartial = new Promise<ServerResponse>(resolve => { respond = resolve; });
  busy.appendAudio(long);
  const slowPartial = await busyPartial;
  busy.appendAudio(long);
  busy.appendAudio(silent);
  respond = res => res.end('whole turn');
  slowPartial.end('late hypothesis');
  assert.equal((await once(busy, 'event', { signal }))[0].type, done);
  assert.deepEqual(busyEvents.map(e => e.type), [start, stop, done]);
  assert.equal(requests.length, busyRequests + 2);
  assert.equal(requests.at(-1)?.length, 4.5 * 16000);
  busy.close();

  // A running partial leaves all three final slots available. Hangup flushes
  // the third turn immediately and waits for final results, even while busy.
  const draining = new LocalAsr(true);
  await draining.connect();
  const drainEvents: typeof events = [];
  draining.on('event', e => drainEvents.push(e));
  const drainPartial = new Promise<ServerResponse>(resolve => { respond = resolve; });
  draining.appendAudio(long);
  const pendingPartial = await drainPartial;
  draining.appendAudio(silent);
  draining.appendAudio(turn);
  draining.appendAudio(speech);
  const drained = draining.drain();
  assert.equal(drainEvents.at(-1)?.type, stop);
  respond = res => res.end('completed during drain');
  pendingPartial.end('stale during drain');
  await drained;
  assert.deepEqual(drainEvents.filter(e => e.type === done).map(e => e.item_id), ['asr-1', 'asr-2', 'asr-3']);
  assert(!drainEvents.some(e => e.type === partial));
  draining.close();

  const failedPartial = new LocalAsr(true);
  await failedPartial.connect();
  const failure = new Promise<ServerResponse>(resolve => { respond = resolve; });
  failedPartial.appendAudio(long);
  const rejectedPartial = await failure;
  rejectedPartial.writeHead(503).end();
  respond = res => res.end('final after failure');
  failedPartial.appendAudio(silent);
  assert.equal((await once(failedPartial, 'event', { signal }))[0].transcript, 'final after failure');
  assert(failedPartial.open);
  failedPartial.close();

  const closedPartial = new LocalAsr(true);
  await closedPartial.connect();
  const partialEvents: typeof events = [];
  closedPartial.on('event', e => partialEvents.push(e));
  const heldPartial = new Promise<ServerResponse>(resolve => { respond = resolve; });
  closedPartial.appendAudio(long);
  const heldResponse = await heldPartial;
  const aborted = once(heldResponse, 'close', { signal });
  closedPartial.close();
  await aborted;
  assert.deepEqual(partialEvents.map(e => e.type), [start]);

  for (respond of [
    (res: ServerResponse) => { res.writeHead(302, { location: '/health' }).end(); },
    (res: ServerResponse) => { res.setHeader('content-type', 'application/json').end('{}'); },
    (res: ServerResponse) => { res.end(Buffer.alloc(8193)); },
    (res: ServerResponse) => { res.end(Buffer.from([0xff])); },
  ]) {
    const bad = new LocalAsr();
    await bad.connect();
    bad.appendAudio(turn);
    assert.deepEqual(await once(bad, 'close', { signal }), [1011]);
    assert(!bad.open);
  }

  const pending = new LocalAsr();
  await pending.connect();
  let completions = 0;
  pending.on('event', e => { if (e.type === done) completions++; });
  const delayed = new Promise<ServerResponse>(resolve => { respond = resolve; });
  pending.appendAudio(turn);
  const stalled = await delayed;
  const cancelled = once(stalled, 'close', { signal });
  pending.close();
  await cancelled;
  stalled.end('stale');
  assert.equal(completions, 0);

  const overloaded = new LocalAsr();
  await overloaded.connect();
  const closed = once(overloaded, 'close', { signal });
  for (let i = 0; i < 4; i++) overloaded.appendAudio(turn);
  assert.deepEqual(await closed, [1011]);
} finally {
  server.closeAllConnections();
  server.close();
}
console.log('PASS local speech recognition, readiness, VAD, rolling hypotheses, turn isolation and cancellation');
