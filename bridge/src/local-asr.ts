import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { isUtf8 } from 'node:buffer';
import { setTimeout as sleep } from 'node:timers/promises';
import { decode, rms } from './audio.ts';
import { rendererPort } from './scripted.ts';

export function asrPort(): number | undefined {
  const value = process.env.COHERE_PORT ?? '';
  return /^\d{4,5}$/.test(value) && +value >= 1024 && +value <= 65535 && +value !== rendererPort()
    ? +value : undefined;
}

// Neither endpoint accepts URLs, redirects, credentials or caller context.
function companion(port: number, signal: AbortSignal, pcm?: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Local speech recognition unavailable.'));
    const req = request({
      hostname: '127.0.0.1', port, agent: false, signal,
      path: pcm ? '/transcribe' : '/health', method: pcm ? 'POST' : 'GET',
      headers: pcm ? { 'content-type': 'audio/x-pcm-s16le-8000', 'content-length': pcm.length } : {},
    }, res => {
      const size = Number(res.headers['content-length']);
      if (res.statusCode !== 200 || res.headers['content-type'] !== 'text/plain; charset=utf-8' ||
          !Number.isInteger(size) || size < 0 || size > 8192) {
        res.destroy();
        return fail();
      }
      const chunks: Buffer[] = [];
      res.on('error', fail);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const data = Buffer.concat(chunks);
        if (!res.complete || data.length !== size || !isUtf8(data)) return fail();
        resolve(data.toString('utf8'));
      });
    });
    req.on('error', fail);
    req.end(pcm);
  });
}

export async function probeAsr(signal: AbortSignal): Promise<{
  state: 'ready' | 'not_configured' | 'unavailable'; latency_ms: number | null;
}> {
  const port = asrPort();
  if (!port) return { state: 'not_configured', latency_ms: null };
  const start = performance.now();
  let ready = false;
  try {
    ready = await companion(port, AbortSignal.any([signal, AbortSignal.timeout(3000)])) === 'ready';
  } catch { /* Report readiness only. */ }
  return { state: ready ? 'ready' : 'unavailable', latency_ms: Math.round(performance.now() - start) };
}

type Turn = { item_id: string; audio: Buffer };
const partialIntervalFrames = 100;

// One instance per call. Only the numeric port and decoded speech reach HTTP.
export class LocalAsr extends EventEmitter {
  openedAt?: number;
  closed = false;
  readonly textItems = 0;
  private port?: number;
  private lifetime = new AbortController();
  private frames: Buffer[] = [];
  private tail = Buffer.alloc(0);
  private loud = 0;
  private quiet = 0;
  private sequence = 0;
  private speaking?: string;
  private silenceTimer?: NodeJS.Timeout;
  private queue: Turn[] = [];
  private work?: Promise<void>;
  private partialInFlight = false;
  private draining = false;
  private readonly rolling: boolean;

  constructor(rolling = false) {
    super();
    this.rolling = rolling;
  }

  async connect() {
    const port = asrPort();
    if (!port || this.closed || this.open) throw new Error('Configure a distinct local COHERE_PORT.');
    this.port = port;
    this.openedAt = Date.now();
  }
  get open() { return this.openedAt !== undefined && !this.closed; }
  async drain(): Promise<void> {
    this.draining = true;
    clearTimeout(this.silenceTimer);
    this.endpoint();
    if (this.work) await Promise.race([this.work, sleep(5000, undefined, { ref: false })]);
  }

  seconds() { return 0; }
  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.silenceTimer);
    this.lifetime.abort();
    this.queue = [];
    this.frames = [];
    this.tail = Buffer.alloc(0);
    this.emit('close', code);
  }

  send(event: Record<string, unknown>) {
    if (this.open && event.type === 'session.update') {
      queueMicrotask(() => {
        if (this.open) this.emit('event', { type: 'session.updated' });
      });
    }
  }

  // 20 ms PCMU frames, 200 ms pre-roll, 60 ms to trigger and 500 ms to stop.
  // Split long prompts at the companion's 30 s limit without ending the call.
  appendAudio(chunk: Buffer) {
    if (!this.open || this.draining || !chunk.length) return;
    if (chunk.length > 16000) return this.close(1011);
    clearTimeout(this.silenceTimer);
    const input = Buffer.concat([this.tail, chunk]);
    let i = 0;
    for (; i + 160 <= input.length && this.open; i += 160) {
      const frame = input.subarray(i, i + 160);
      this.frames.push(frame);
      const active = rms(frame) >= 450;
      this.loud = active ? this.loud + 1 : 0;
      this.quiet = active ? 0 : this.quiet + 1;
      if (!this.speaking && this.frames.length > 10) this.frames.shift();
      if (!this.speaking && this.loud >= 3) {
        this.speaking = 'asr-' + (++this.sequence);
        this.emit('event', { type: 'input_audio_buffer.speech_started', item_id: this.speaking });
      }
      if (this.speaking && (this.quiet >= 25 || this.frames.length >= 1500)) this.endpoint();
      else if (this.open && this.rolling && this.speaking && !this.work &&
          this.frames.length % partialIntervalFrames === 0) {
        this.work = this.transcribe({ item_id: this.speaking, audio: Buffer.concat(this.frames) });
      }
    }
    if (!this.open) return;
    this.tail = Buffer.from(input.subarray(i));
    if (this.speaking) this.silenceTimer = setTimeout(() => this.endpoint(), 650);
  }

  private endpoint() {
    if (!this.open || !this.speaking) return;
    // A speculative request does not consume one of the three final-turn slots.
    if (this.queue.length >= (this.partialInFlight ? 3 : 2)) return this.close(1011);
    const item_id = this.speaking;
    this.speaking = undefined;
    this.loud = this.quiet = 0;
    this.queue.push({ item_id, audio: Buffer.concat(this.frames) });
    this.frames = [];
    // Emit immediately, before HTTP. A delayed result cannot acquire a newer
    // turn's approval to transfer, even if another speaker has since stopped.
    this.emit('event', { type: 'input_audio_buffer.speech_stopped', item_id });
    if (this.open && !this.work) this.work = this.transcribe();
  }

  private async recognize(audio: Buffer) {
    const samples = decode(audio);
    const pcm = Buffer.alloc(samples.length * 2);
    for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(samples[i], i * 2);
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10000)]);
    return (await companion(this.port!, signal, pcm)).trim();
  }

  private async transcribe(partial?: Turn) {
    try {
      if (partial) {
        this.partialInFlight = true;
        const transcript = await this.recognize(partial.audio).catch(() => undefined);
        this.partialInFlight = false;
        if (this.open && this.speaking === partial.item_id && transcript !== undefined) {
          this.emit('event', {
            type: 'conversation.item.input_audio_transcription.partial',
            item_id: partial.item_id, transcript,
          });
        }
      }
      while (this.open && this.queue.length) {
        const { item_id, audio } = this.queue.shift()!;
        const transcript = await this.recognize(audio);
        if (this.open && transcript)
          this.emit('event', { type: 'conversation.item.input_audio_transcription.completed', item_id, transcript });
      }
    } catch { this.close(1011); }
    finally { this.work = undefined; }
  }
}
