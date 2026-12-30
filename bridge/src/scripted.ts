// Optional on-device renderer. No URL overrides, proxies, redirects, keys or
// conversation history. Only the literal line goes to the local companion.
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { encode, rms } from './audio.ts';
import type { Runtime } from './call-types.ts';
import { playAudio, endPlaybackSegment } from './playback.ts';

export function rendererPort(): number | undefined {
  const port = process.env.KOKORO_PORT ?? '';
  return /^\d{4,5}$/.test(port) && +port>=1024 && +port<=65535 ? +port : undefined;
}

export async function renderLine(text:string, signal:AbortSignal):Promise<Buffer> {
  const port = rendererPort();
  if (!port || !text.trim() || Buffer.byteLength(text)>16384) throw new Error('Local script unavailable.');
  const timeout = AbortSignal.timeout(10000);
  return new Promise((resolve,reject)=>{
    const fail = () => reject(new Error('Local script rendering failed.'));
    const req = request({
      hostname:'127.0.0.1', port, path:'/render', method:'POST', agent:false,
      headers:{'content-type':'text/plain; charset=utf-8','content-length':Buffer.byteLength(text)},
      signal:AbortSignal.any([signal,timeout]),
    },res=>{
      const size = Number(res.headers['content-length']);
      if (res.statusCode!==200 || res.headers['content-type']!=='audio/x-pcm-s16le-8000' ||
          !Number.isInteger(size) || size<1600 || size>16000*120 || size%2) {
        res.destroy(); fail(); return;
      }
      const chunks:Buffer[] = [];
      res.on('error',fail);
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>{
        const pcm = Buffer.concat(chunks);
        if (!res.complete || pcm.length!==size) return fail();
        const samples = new Int16Array(size/2);
        for (let i=0;i<samples.length;i++) samples[i]=pcm.readInt16LE(2*i);
        const audio = encode(samples);
        if (rms(audio)<40) return fail();
        resolve(audio);
      });
    });
    req.on('error',fail);
    req.end(text);
  });
}

export type Script = {
  id:string; interruptible:boolean; controller:AbortController;
  acknowledge:()=>void; done:Promise<boolean>;
};

// Only a matching Asterisk boundary completes the line. A flush, stale
// boundary, changed leg, timeout or socket loss must never count as delivery.
export async function playScript(rt:Runtime,source:string | Buffer,interruptible:boolean,beforePlay?:()=>boolean):Promise<boolean> {
  const media = rt.media, leg = rt.handoff;
  if (!media || rt.script || rt.play.playing || rt.ended || rt.ending || rt.muted) throw new Error('Script playback unavailable.');
  const controller = new AbortController();
  const {signal} = controller;
  let acknowledge!:()=>void, finish!:(played:boolean)=>void;
  const ack = new Promise<void>(resolve=>{ acknowledge=resolve; });
  const done = new Promise<boolean>(resolve=>{ finish=resolve; });
  let played = false;
  const id = 'local-'+randomUUID();
  rt.script = {id,controller,interruptible,acknowledge,done};
  const valid = () => !rt.ended && !rt.ending && !rt.rec.endReason && !rt.muted && !rt.aiDetached &&
    rt.media===media && rt.handoff===leg && media.open!==false;
  let timer:NodeJS.Timeout|undefined;
  try {
    const audio = typeof source === 'string' ? await renderLine(source,signal) : source;
    if (signal.aborted || !valid() || (beforePlay && !beforePlay())) throw new Error();
    // Keep at most about a second ahead of Asterisk even for long scripts.
    timer = setTimeout(()=>controller.abort('timeout'),audio.length/8+5000);
    const started = Date.now();
    const chunk = 4000;
    for (let start=0;start<audio.length;start+=chunk) {
      const delay = started+start/8-500-Date.now();
      if (delay>0) await wait(delay,undefined,{signal});
      if (!valid() || signal.aborted) throw new Error();
      playAudio(rt,audio.subarray(start,start+chunk),id);
    }
    signal.addEventListener('abort',acknowledge,{once:true});
    endPlaybackSegment(rt);
    await ack;
    if (!valid() || signal.aborted) throw new Error();
    played = true;
    return true;
  } catch {
    if (rt.play.itemId===id && rt.play.playing) {
      media.flush();
      rt.play.playing = rt.play.buffering = false;
    }
    if (signal.reason==='interrupted') return false;
    throw new Error('Local speech failed or playback was not confirmed.');
  } finally {
    clearTimeout(timer);
    rt.script = undefined;
    finish(played);
  }
}
