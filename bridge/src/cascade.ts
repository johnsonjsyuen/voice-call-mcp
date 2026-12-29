import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { statSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { decode, rms } from './audio.ts';
import { renderLine, rendererPort } from './scripted.ts';
import { routerTurn, type Message, type Tool } from './text-turn.ts';

const socketPath='/run/voice-pi/pi.sock';
function asrPort() {
  const value=process.env.COHERE_PORT ?? '';
  if (!/^\d{4,5}$/.test(value) || +value<1024 || +value>65535 || +value===rendererPort())
    throw Error('Set COHERE_PORT to a distinct local port.');
  return +value;
}

export function assertLocalReady(voice:{voiceProvider:string;mode:string;routerKey:string;greetings:unknown[]},callback:boolean) {
  asrPort();
  if (voice.mode!=='live' || !rendererPort()) throw Error('Local speech needs live mode and KOKORO_PORT.');
  if (callback) throw Error('Callback tasks are unavailable with local speech.');
  if (voice.voiceProvider==='local-pi') {
    if (voice.greetings.length) throw Error('Pi cannot select saved greetings.');
    if (!statSync(socketPath,{throwIfNoEntry:false})?.isSocket()) throw Error('Pi companion unavailable.');
  } else if (!voice.routerKey.trim()) throw Error('Set OPENROUTER_API_KEY for local speech.');
}

// A numeric loopback address or private Unix socket only. No proxy, redirects or credentials.
function localText(kind:'asr'|'pi',body:Buffer,signal:AbortSignal):Promise<string> {
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(Error('Local companion failed'));
    const req=request({
      ...(kind==='asr' ? {hostname:'127.0.0.1',port:asrPort(),path:'/transcribe'} : {socketPath,path:'/turn'}),
      method:'POST',agent:false,signal,
      headers:{'content-type':kind==='asr'?'audio/x-pcm-s16le-8000':'application/json','content-length':body.length},
    },res=>{
      const size=Number(res.headers['content-length']);
      if (res.statusCode!==200 || !Number.isInteger(size) || size<0 || size>8192 ||
          res.headers['content-type']!=='text/plain; charset=utf-8') { res.destroy(); fail(); return; }
      const chunks:Buffer[]=[];
      res.on('error',fail);
      res.on('data',b=>chunks.push(b));
      res.on('end',()=>{
        const data=Buffer.concat(chunks);
        if (!res.complete || data.length!==size) return fail();
        resolve(data.toString('utf8').trim());
      });
    });
    req.on('error',fail);
    req.end(body);
  });
}

export class Cascade extends EventEmitter {
  openedAt?:number;
  closed=false;
  textItems=0;
  private endedAt?:number;
  private pi:boolean;
  private key='';
  private lifetime=new AbortController();
  private turn?:AbortController;
  private sequence=0;
  private seen=new Set<string>();
  private actionsThisTurn=new Set<string>();
  private history:Message[]=[];
  private context='';
  private tools:Tool[]=[];
  private listenOnly=false;
  private tail=Buffer.alloc(0);
  private frames:Buffer[]=[];
  private loud=0;
  private quiet=0;
  private speaking=false;
  private silenceTimer?:NodeJS.Timeout;
  private queue:Buffer[]=[];
  private transcribing=false;

  constructor(pi:boolean) { super(); this.pi=pi; }
  async connect(_url:string,key:string) {
    if (this.closed || (!this.pi && !key.trim()) || (this.pi && key)) throw Error('Invalid text backend.');
    this.key=key;
    this.openedAt=Date.now();
  }
  get open() { return !!this.openedAt && !this.closed; }
  seconds() { return this.openedAt ? ((this.endedAt ?? Date.now())-this.openedAt)/1000 : 0; }
  close() {
    if (this.closed) return;
    this.closed=true;
    this.endedAt=Date.now();
    clearTimeout(this.silenceTimer);
    this.lifetime.abort();
    this.turn?.abort();
    this.queue=[]; this.frames=[]; this.history=[]; this.key='';
    this.emit('close',1000);
  }
  private event(type:string,fields:object={}) {
    if (this.open) this.emit('event',{type,...fields});
  }
  private remember(role:Message['role'],content:string) {
    if (content.length>4096) throw Error('Turn too large');
    this.history.push({role,content});
    if (this.history.length>10) this.history.shift();
  }
  private cancel() {
    if (!this.turn) return;
    this.turn.abort();
    this.turn=undefined;
    this.event('response.done',{response:{status:'cancelled'}});
  }
  send(event:Record<string,any>) {
    if (!this.open) return;
    try {
      switch (event.type) {
        case 'session.update': {
          const s=event.session;
          if (s.instructions.length>8192) throw Error();
          this.context=s.instructions;
          this.tools=s.tools.map((t:any)=>t.function ?? t);
          this.listenOnly=s.listenOnly || this.tools.some(t=>t.name==='classify_answer');
          this.event('session.updated');
          break;
        }
        case 'conversation.item.create': {
          const item=event.item;
          if (item.type==='function_call_output') {
            if (this.seen.has(item.call_id)) this.remember('user','Bridge result: '+item.output);
          } else if (item.type==='message' && typeof item.content?.[0]?.text==='string') {
            this.remember('user',item.content[0].text);
          } else throw Error();
          break;
        }
        case 'response.create': void this.respond(); break;
        case 'conversation.item.truncate':
          if (this.history.at(-1)?.role==='assistant') this.history.pop();
          this.cancel();
          break;
        case 'response.cancel': this.cancel(); break;
      }
    } catch { this.close(); }
  }

  // 20 ms PCMU frames. Keep 200 ms pre-roll, trigger after 60 ms, end at
  // 500 ms quiet. A stopped media stream also arms an endpoint.
  appendAudio(chunk:Buffer) {
    if (!this.open) return;
    if (chunk.length>16000) return this.close();
    const input=Buffer.concat([this.tail,chunk]);
    let i=0;
    for (;i+160<=input.length && this.open;i+=160) {
      const frame=input.subarray(i,i+160);
      this.frames.push(frame);
      const active=rms(frame)>=450;
      this.loud=active ? this.loud+1 : 0;
      this.quiet=active ? 0 : this.quiet+1;
      if (!this.speaking && this.frames.length>10) this.frames.shift();
      if (!this.speaking && this.loud>=3) {
        this.speaking=true;
        this.event('input_audio_buffer.speech_started');
        this.cancel();
      }
      if (this.speaking && this.frames.length>1500) return this.close();
      if (this.speaking && this.quiet>=25) this.endpoint();
    }
    this.tail=Buffer.from(input.subarray(i));
    clearTimeout(this.silenceTimer);
    if (this.speaking && this.open) this.silenceTimer=setTimeout(()=>this.endpoint(),650);
  }
  private endpoint() {
    this.speaking=false; this.loud=this.quiet=0;
    if (this.queue.length>=2) return this.close();
    this.queue.push(Buffer.concat(this.frames));
    this.frames=[];
    if (!this.transcribing) void this.transcribe();
  }
  private async transcribe() {
    this.transcribing=true;
    let heard=false;
    try {
      while (this.open && this.queue.length) {
        const samples=decode(this.queue.shift()!);
        const pcm=Buffer.alloc(samples.length*2);
        for (let i=0;i<samples.length;i++) pcm.writeInt16LE(samples[i],i*2);
        const transcript=await localText('asr',pcm,AbortSignal.any([this.lifetime.signal,AbortSignal.timeout(10000)]));
        if (!this.open) return;
        if (transcript) {
          heard=true;
          this.actionsThisTurn.clear();
          this.remember('user','Caller: '+transcript);
          this.event('conversation.item.input_audio_transcription.completed',{transcript});
        }
      }
      this.transcribing=false;
      if (!this.speaking) {
        this.event('input_audio_buffer.speech_stopped');
        if (heard && !this.listenOnly) void this.respond();
      }
    } catch { this.close(); }
  }
  private async respond() {
    if (!this.open || this.listenOnly || this.turn || this.speaking || this.transcribing) return;
    const controller=this.turn=new AbortController();
    const signal=AbortSignal.any([controller.signal,this.lifetime.signal,AbortSignal.timeout(30000)]);
    const id='local-turn-'+(++this.sequence);
    this.event('response.created');
    try {
      signal.throwIfAborted();
      const messages:Message[]=[{role:'system',content:this.context},...this.history];
      if (!this.history.length) messages.push({role:'user',content:'Open the call now.'});
      const {text,action}=this.pi
        ? {text:await localText('pi',Buffer.from(JSON.stringify(messages)),signal),action:undefined}
        : await routerTurn(this.key,messages,this.tools,signal);
      signal.throwIfAborted();
      if (action) {
        const args=JSON.parse(action.arguments);
        const fingerprint=action.name+JSON.stringify(args,Object.keys(args).sort());
        if (this.seen.size>=64 || this.seen.has(action.id) || this.actionsThisTurn.has(fingerprint)) throw Error();
        this.actionsThisTurn.add(fingerprint);
        this.seen.add(action.id);
        this.remember('assistant','Requested '+action.name);
        this.event('response.function_call_arguments.done',{call_id:action.id,name:action.name,arguments:action.arguments});
      } else {
        if (!text || text.length>1200) throw Error();
        const audio=await renderLine(text,signal);
        signal.throwIfAborted();
        if (audio.length>240000) throw Error();
        for (let i=0;i<audio.length;i+=4000) {
          if (i>0) await wait(500,undefined,{signal});
          signal.throwIfAborted();
          this.event('response.output_audio.delta',{item_id:id,delta:audio.subarray(i,i+4000).toString('base64')});
        }
        this.remember('assistant',text);
        this.event('response.output_audio_transcript.done',{item_id:id,transcript:text});
        this.event('response.output_audio.done',{item_id:id});
      }
      if (this.turn!==controller) return;
      this.turn=undefined;
      this.event('response.done',{response:{status:'completed'}});
    } catch { if (this.turn===controller) this.close(); }
  }
}
