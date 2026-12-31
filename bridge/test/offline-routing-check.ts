// Exercise live routing with synthetic PCMU, loopback companions and fake ARI.
// Block the shared WebSocket transport even if a provider is chosen by mistake.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { mock } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Ari } from '../src/ari.ts';
import { decode, silence, tone } from '../src/audio.ts';
import type { MediaConn } from '../src/media.ts';
import { testDataDir } from './test-data.ts';

process.env = {
  DATA_DIR:testDataDir(), VOICE_PROVIDER:'openai', GROK_MODE:'live',
  ALLOWED_EXTENSIONS:'1001', HANDOFF_TARGET:'1006', DISCLOSURE_GREETING:'false',
  INBOUND_ANSWER_DELAY_MS:'0', VOICEMAIL_RING_SECONDS:'0',
};
const { config, applySettings } = await import('../src/config.ts');
const { GrokSession } = await import('../src/grok.ts');
const { CallManager } = await import('../src/calls.ts');
const { preflightCall } = await import('../src/preflight.ts');
const { closeStore } = await import('../src/store.ts');
const sockets = mock.method(GrokSession.prototype,'connect',async () => {
  throw Error('Unexpected remote voice connection');
});

const clip = tone(440,200);
const turn = Buffer.concat([clip,silence(540)]);
const replies:(string | null)[] = [];
let healthy = true;
const asr = createServer(async (req,res)=>{
  assert.equal(req.headers.authorization,undefined);
  res.setHeader('content-type','text/plain; charset=utf-8');
  if (req.method==='GET' && req.url==='/health') return res.end(healthy ? 'ready' : 'offline');
  assert.equal(req.url,'/transcribe');
  assert.equal(req.method,'POST');
  assert.equal(req.headers['content-type'],'audio/x-pcm-s16le-8000');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  assert(Buffer.concat(chunks).includes(Buffer.from(decode(clip).buffer)));
  const text = replies.shift();
  if (text===null) return res.writeHead(503).end();
  assert(text,'unexpected ASR request');
  res.end(text);
}).listen(0,'127.0.0.1');
const renderer = createServer(async (req,res)=>{
  assert.equal(req.url,'/render');
  assert.equal(req.headers.authorization,undefined);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(),config.voicemailGreeting);
  res.setHeader('content-type','audio/x-pcm-s16le-8000');
  res.end(Buffer.from(decode(clip).buffer));
}).listen(0,'127.0.0.1');
await Promise.all([once(asr,'listening'),once(renderer,'listening')]);
const port = (server:typeof asr)=>String((server.address() as {port:number}).port);
class FakeAri extends EventEmitter {
  connected = true;
  originated:string[] = [];
  hung:string[] = [];
  digits:string[] = [];
  mediaId = '';
  async req() { return []; }
  async originate({channelId}:{channelId:string}) { this.originated.push(channelId); }
  async sendDtmf(_:string,key:string) { this.digits.push(key); }
  async answer() {}
  async mute() {}
  async hangup(id:string) { this.hung.push(id); }
  async createBridge(id:string) { return {id}; }
  async addToBridge() {}
  async removeFromBridge() {}
  async destroyBridge() {}
  async externalMediaWs({callId}:{callId:string}) { this.mediaId=callId; }
}
async function until(check:()=>boolean,label:string) {
  for (let i=0;i<350;i++) { if (check()) return; await wait(10); }
  assert.fail('Timed out: '+label);
}
const dial = {destination:'1001',objective:'Synthetic routing test',confirm:true};
const listen = {...dial,callMode:'listen'} as const;
async function scenario(test:(calls:InstanceType<typeof CallManager>,ari:FakeAri)=>Promise<void>) {
  const ari = new FakeAri();
  const calls = new CallManager(ari as unknown as Ari);
  try { await test(calls,ari); }
  finally { await calls.shutdown(); }
  assert.equal(sockets.mock.callCount(),0);
  assert.equal(replies.length,0);
}
async function attach(calls:InstanceType<typeof CallManager>,ari:FakeAri,outboundId?:string) {
  if (outboundId) ari.emit('event',{type:'StasisStart',args:['outbound',outboundId],channel:{id:'out-'+outboundId}});
  else ari.emit('event',{type:'StasisStart',args:['inbound','1001','internal'],channel:{id:'in',dialplan:{exten:'1002'}}});
  await until(()=>!!ari.mediaId,'media setup');
  const audio:Buffer[] = [];
  const media = Object.assign(new EventEmitter(),{
    callId:ari.mediaId, audio, close(){}, flush(){}, sendAudio(data:Buffer){ audio.push(data); },
    command(name:string,params:object){
      if (name==='STOP_MEDIA_BUFFERING') setImmediate(()=>media.emit('control',{event:'MEDIA_BUFFERING_COMPLETED',...params}));
    },
  });
  calls.attachMedia(media as unknown as MediaConn);
  ari.emit('event',{type:'StasisStart',args:[],channel:{id:'media-'+ari.mediaId}});
  media.emit('start');
  return media;
}
try {
  mkdirSync(config.dataDir+'/recordings',{recursive:true});
  writeFileSync(config.dataDir+'/recordings/approved.ulaw',clip);
  await scenario(async (calls,ari)=>{
    await assert.rejects(calls.makeCall(listen),/cohere|asr|transcri/i);
    await assert.rejects(calls.makeCall(dial),/key|credential/i);
    assert.equal(ari.originated.length,0);
    const rec = await calls.makeCall({...dial,callMode:'playback',recordingId:'approved'});
    assert.equal(rec.setupReceipt?.selected.model,'none');
    const media = await attach(calls,ari,rec.id);
    await until(()=>rec.endReason==='playback_complete','recording without any speech service');
    assert.deepEqual(Buffer.concat(media.audio),clip);
  });
  process.env.COHERE_PORT=port(asr);
  await scenario(async (calls,ari)=>{
    const check = ()=>preflightCall(calls,ari as unknown as Ari,undefined,listen,
      {control:true,transcript:true},AbortSignal.timeout(3000));
    healthy=false;
    const unavailable = await check();
    assert.equal(unavailable.candidates[0].transcription,false);
    assert(unavailable.candidates[0].reasons.includes('cohere_unavailable'));
    await assert.rejects(calls.makeCall(listen),/cohere|asr|transcri/i);
    assert.equal(ari.originated.length,0);
    healthy=true;
    const plan = await check();
    assert.equal(plan.candidates[0].provider,'local');
    assert.equal(plan.candidates[0].requires_cohere,true);
    assert.equal(plan.candidates[0].transcription,true);
    assert(!plan.candidates[0].reasons.includes('voice_unavailable'));
    const rec = await calls.makeCall(listen);
    assert.equal(rec.setupReceipt?.selected.model,'cohere');
    const media = await attach(calls,ari,rec.id);
    await until(()=>!!calls.calls.get(rec.id)?.openingComplete,'listen opening');
    const menu = 'For sales, press two.';
    replies.push(menu);
    media.emit('audio',turn);
    await until(()=>rec.transcript.some(t=>t.role==='caller' && t.text===menu),'local transcript');
    assert.equal(rec.setupReceipt?.selected.provider,'local');
    assert.equal(rec.setupReceipt?.sessionSubmitted,undefined);
    assert.equal(rec.aiSeconds,0);
    assert.equal(rec.estimatedCostUsd,0);
    assert.deepEqual(ari.digits,[],'listen must not autonomously navigate');
    calls.waitForHuman(rec.id,'cold_handoff',true,{active:()=>true,onRevoke:()=>()=>{}});
    replies.push('This is Sam speaking.');
    media.emit('audio',turn);
    await until(()=>ari.originated.length===2,'local greeting detection');
    assert.equal(rec.handoff?.state,'ringing');
    assert.equal(calls.waitingForHuman(rec.id),false);
    assert.equal(media.audio.length,0);
  });
  config.openaiKey='synthetic-agent-key';
  await scenario(async (calls,ari)=>{
    healthy=false;
    await assert.rejects(calls.makeCall(listen),/cohere|asr|transcri/i);
    assert.equal(ari.originated.length,0,'never dial on failed ASR even with an agent key');
    healthy=true;
    const rec = await calls.makeCall(listen);
    const media = await attach(calls,ari,rec.id);
    await until(()=>!!calls.calls.get(rec.id)?.openingComplete,'listen opening with agent key');
    replies.push(null);
    media.emit('audio',turn);
    await until(()=>ari.hung.includes('out-'+rec.id),'ASR failure ends listen without fallback');
    assert.equal(rec.transcript.some(t=>t.role==='caller'),false);
  });
  // Simulate the end of the agent's private brief. The old session must
  // stop receiving audio before the caller rejoins the owner.
  await scenario(async (calls,ari)=>{
    const rec = await calls.makeCall({...dial,handoff:'monitored'});
    const rt = calls.calls.get(rec.id)!;
    const agent = new GrokSession('synthetic');
    const closed = mock.method(agent,'close',()=>{});
    const remoteAudio = mock.method(agent,'appendAudio',()=>{});
    rt.grok = agent;
    const media = await attach(calls,ari,rec.id);
    rt.handoff = {ownerChannelId:'test-owner'};
    rec.handoff = {mode:'monitored',state:'briefing',requestedBy:'operator',target:'1006',requestedAt:rec.createdAt};
    const connecting = calls['handoffs'].connectOwner(rt);
    media.emit('audio',turn);
    await connecting;
    assert.equal(closed.mock.callCount(),1);
    assert.equal(rec.handoff.state,'connected');
    replies.push('Synthetic joined call.');
    media.emit('audio',turn);
    await until(()=>rec.transcript.some(t=>t.text==='Synthetic joined call.'),'local monitored transcript');
    replies.push(null);
    media.emit('audio',turn);
    await until(()=>rt.aiDetached===true,'failed monitoring detaches');
    assert.equal(ari.hung.includes('out-'+rec.id),false);
    assert.equal(remoteAudio.mock.callCount(),0);
    assert.equal(rec.handoff.state,'connected');
  });
  // A different shared provider must not move voicemail or screening to the cloud.
  applySettings({VOICE_PROVIDER:'xai',VOICEMAIL_MODE:'always'},['VOICE_PROVIDER']);
  process.env.KOKORO_PORT=port(renderer);
  await scenario(async (calls,ari)=>{
    healthy=false;
    const media = await attach(calls,ari);
    await until(()=>ari.hung.includes('in'),'reject unavailable mailbox before greeting');
    assert.equal(media.audio.length,0);
    assert.equal(calls.get(media.callId)?.endReason,'transcription_failed');
    healthy=true;
  });
  await scenario(async (calls,ari)=>{
    const media = await attach(calls,ari);
    const rec = calls.get(media.callId)!;
    await until(()=>!!calls.calls.get(media.callId)?.voicemailListening,'local voicemail greeting');
    assert(media.audio.length>0);
    replies.push('Synthetic message.');
    media.emit('audio',turn);
    await until(()=>rec.transcript.some(t=>t.role==='caller' && t.text==='Synthetic message.'),'local voicemail');
  });
  config.xaiKey='synthetic-agent-key';
  await scenario(async (calls,ari)=>{
    const rec = await calls.makeCall({...dial,handoffOnHuman:'cold',menuChoices:['sales']});
    const media = await attach(calls,ari,rec.id);
    // Both prompts finish before either HTTP response. Keep both in history
    // but act only on the current menu.
    replies.push('For sales, press one.','For sales, press two.');
    media.emit('audio',turn);
    media.emit('audio',turn);
    await until(()=>ari.digits.length===1,'local answer screening');
    assert.equal(rec.transcript.filter(t=>t.role==='caller').length,2);
    assert.deepEqual(ari.digits,['2']);
    assert.equal(ari.originated.length,1);
    assert.equal(media.audio.length,0);
  });
  await scenario(async (calls,ari)=>{
    const rec = await calls.makeCall({...dial,handoffOnHuman:'cold',maxDurationSec:0});
    const media = await attach(calls,ari,rec.id);
    replies.push('Hello?');
    media.emit('audio',turn);
    await until(()=>ari.originated.length===2,'screening rings owner');
    replies.push(null);
    media.emit('audio',turn);
    await until(()=>ari.hung.includes('out-'+rec.id),'recognition loss while ringing stops screening');
    assert.equal(rec.outboundVoicemail?.reason,'voice_error');
  });
  await new Promise<void>(resolve=>asr.close(()=>resolve()));
  await scenario(async (calls,ari)=>{
    await assert.rejects(calls.makeCall(listen),/cohere|asr|transcri/i);
    assert.equal(ari.originated.length,0,'unreachable ASR blocks dialling');
  });
} finally {
  sockets.mock.restore();
  if (asr.listening) asr.close();
  renderer.close();
  closeStore();
}
console.log('PASS live routing with offline listen, approved transfer, playback, voicemail and answer screening');
