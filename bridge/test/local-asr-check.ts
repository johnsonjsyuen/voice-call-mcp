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
  for (let i = 0; i < 15; i++) asr.appendAudio(long);
  asr.appendAudio(turn);
  await once(asr, 'event', { signal });
  await once(asr, 'event', { signal });
  assert.equal(requests[2].length, 30 * 16000);
  assert.equal(requests[3].length, turn.length * 2);
  assert(asr.open);

  // A stopped media stream must still finish the final utterance.
  asr.appendAudio(speech);
  assert.equal((await once(asr, 'event', { signal }))[0].type, stop);
  assert.equal((await once(asr, 'event', { signal }))[0].type, done);
  asr.close();
  await assert.rejects(asr.connect());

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
console.log('PASS local speech recognition, readiness, VAD, turn isolation, bounds and cancellation');
