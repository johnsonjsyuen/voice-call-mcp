// Real MCP and Realtime sockets on loopback, fake Asterisk and Kokoro.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { testDataDir } from './test-data.ts';
import { tone, silence, decode, encode } from '../src/audio.ts';

const lines:string[] = [];
const audio = tone(440,200);
const longLine = tone(770,1350);
let fail = false;
const renderer = createServer(async (req,res)=>{
  assert.equal(req.url,'/render');
  assert.equal(req.headers.authorization,undefined);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  lines.push(Buffer.concat(chunks).toString());
  const body = Buffer.from(decode(lines.at(-1)==='Exact greeting.' ? longLine : audio).buffer);
  res.writeHead(200,{'content-length':body.length,'content-type':'audio/x-pcm-s16le-8000'});
  res.end(fail ? Buffer.alloc(body.length) : body);
}).listen(0,'127.0.0.1');
await once(renderer,'listening');
const peer = new WebSocketServer({host:'127.0.0.1',port:0});
await once(peer,'listening');
const port = (server:{address:()=>unknown})=>(server.address() as {port:number}).port;
const token = 'synthetic-scripted-operator-0123456789';
process.env = {
  DATA_DIR:testDataDir(), MCP_TOKEN:token, MCP_LISTEN_PORT:'0', ALLOWED_EXTENSIONS:'1001',
  MOCK_GROK_URL:'ws://127.0.0.1:'+port(peer)+'/v1/realtime', OUTBOUND_GREET_WAIT_MS:'0',
  VOICE_PROVIDER:'openai', GROK_MODE:'mock', HANDOFF_TARGET:'1006', DISCLOSURE_GREETING:'true',
  KOKORO_PORT:String(port(renderer)), INBOUND_ANSWER_DELAY_MS:'0', VOICEMAIL_RING_SECONDS:'0',
  DISCLOSURE_TEXT:'Synthetic outbound.', INBOUND_DISCLOSURE_TEXT:'Synthetic inbound.',
};
const { config } = await import('../src/config.ts');
const { CallManager } = await import('../src/calls.ts');
const { startMcp } = await import('../src/mcp.ts');
const { closeStore, database } = await import('../src/store.ts');
database();

class Ari extends EventEmitter {
  connected = true;
  originated:string[] = [];
  digits:string[] = [];
  hung:string[] = [];
  mediaId = '';
  tones = 0;
  async originate({channelId}:{channelId:string}) { this.originated.push(channelId); }
  async sendDtmf(_:string,key:string) { this.digits.push(key); }
  async req(method:string,path:string) { if (method==='POST' && path.includes('voicemail')) this.tones++; return []; }
  async hangup(id:string) { this.hung.push(id); }
  async answer() {}
  async mute() {}
  async createBridge(id:string) { return {id}; }
  async addToBridge() {}
  async removeFromBridge() {}
  async destroyBridge() {}
  async externalMediaWs({callId}:{callId:string}) { this.mediaId=callId; }
}
class Media extends EventEmitter {
  callId = '';
  boundaries:string[] = [];
  chunks:Buffer[] = [];
  flushes = 0;
  close() {}
  flush() { this.flushes++; }
  sendAudio(buf:Buffer) { this.chunks.push(buf); }
  command(name:string,params:any) {
    if (name==='STOP_MEDIA_BUFFERING') this.boundaries.push(params.correlation_id);
  }
  ack(id=this.boundaries.at(-1)) { this.emit('control',{event:'MEDIA_BUFFERING_COMPLETED',correlation_id:id}); }
}
async function until(predicate:()=>boolean,label:string) {
  for (let i=0;i<350;i++) { if (predicate()) return; await wait(10); }
  assert.fail('Timed out: '+label);
}
const sessions:{ws:WebSocket;sent:any[]}[]=[];
peer.on('connection',ws=>{
  const sent:any[]=[];
  sessions.push({ws,sent});
  ws.on('message',raw=>{
    const event = JSON.parse(raw.toString());
    assert.notEqual(event.item?.type,'force_message');
    sent.push(event);
    if (event.type==='session.update') ws.send(JSON.stringify({type:'session.updated'}));
  });
});
async function scenario(incoming:boolean,extra:object,run:(f:{
  ari:Ari; media:Media; calls:InstanceType<typeof CallManager>; id:string;
  sent:any[]; send:(event:object)=>void; tool:(name:string,args:object)=>Promise<string>;
})=>Promise<void>) {
  const ari = new Ari();
  const calls = new CallManager(ari as any);
  const server = startMcp(calls,ari as any);
  await once(server,'listening');
  async function tool(name:string,args:object) {
    const res = await fetch('http://127.0.0.1:'+port(server)+'/mcp',{
      method:'POST',headers:{connection:'close',authorization:'Bearer '+token,accept:'application/json, text/event-stream',
        'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    const body:any = await res.json();
    return body.result.content[0].text;
  }
  const before = sessions.length;
  lines.length=0;
  try {
    if (incoming) {
      ari.emit('event',{type:'StasisStart',args:['inbound','1001','internal'],channel:{id:'in',dialplan:{exten:'1002'}}});
    } else {
      const result = await tool('make_call',{destination:'1001',objective:'Synthetic',confirm:true,...extra});
      assert.match(result,/call_id/);
      const id = JSON.parse(result).call_id;
      ari.emit('event',{type:'StasisStart',args:['outbound',id],channel:{id:'out-'+id}});
    }
    await until(()=>!!ari.mediaId,'media setup');
    const media = new Media();
    media.callId = ari.mediaId;
    calls.attachMedia(media as any);
    media.emit('start');
    await until(()=>!!sessions[before]?.sent.length,'session');
    const {ws,sent} = sessions[before];
    const send = (event:object)=>ws.send(JSON.stringify(event));
    await run({ari,media,calls,id:ari.mediaId,sent,send,tool});
  } finally {
    await calls.shutdown();
    server.close();
  }
}
const transcript = (text:string)=>({type:'conversation.item.input_audio_transcription.completed',transcript:text});
try {
  config.greetings=[{id:'hello',language:'en',direction:'outbound',text:'Exact greeting.'}];
  await scenario(false,{greeting_id:'hello'},async ({media,id,sent,send,tool,calls})=>{
    await until(()=>media.boundaries.length===1,'disclosure');
    assert.deepEqual(lines,['Synthetic outbound.']);
    media.emit('audio',audio);
    media.ack('wrong');
    send({type:'input_audio_buffer.speech_started'});
    await wait(50);
    assert.equal(media.flushes,0);
    assert(!sent.some(e=>['response.create','input_audio_buffer.append'].includes(e.type)));
    media.ack();
    await until(()=>sent.some(e=>e.type==='response.create'),'choose greeting');
    send({type:'response.done',response:{status:'completed',output:[{type:'function_call',name:'choose_greeting',call_id:'choice',arguments:'{"id":"hello"}'}]}});
    await until(()=>media.boundaries.length===2,'saved greeting');
    assert.equal(lines[1],'Exact greeting.');
    assert.deepEqual(Buffer.concat(media.chunks.slice(1)),encode(decode(longLine)));
    assert.equal(calls.get(id)?.greetingId,'hello');
    const say = tool('say',{call_id:id,text:'Read 4 2.',interruptible:false});
    await wait(70);
    assert.equal(lines.length,2);
    media.ack();
    await until(()=>media.boundaries.length===3,'say');
    assert.equal(lines[2],'Read 4 2.');
    send({type:'input_audio_buffer.speech_started'});
    const handoff = tool('handoff_call',{call_id:id,mode:'cold'});
    media.ack(media.boundaries[1]);
    await wait(60);
    assert.equal(media.flushes,0);
    assert.equal(calls.get(id)?.handoff,undefined);
    media.ack();
    assert.equal(JSON.parse(await say).said,'Read 4 2.');
    assert.equal(JSON.parse(await handoff).handoff.state,'ringing');
  });
  config.greetings=[];
  await scenario(true,{},async ({media,id,tool,send,sent})=>{
    await until(()=>media.boundaries.length===1,'incoming disclosure');
    assert.equal(lines[0],'Synthetic inbound.');
    media.ack();
    await until(()=>sent.some(e=>e.type==='response.create'),'incoming conversation');
    send({type:'response.done',response:{status:'completed'}});
    const first = tool('say',{call_id:id,text:'First.'});
    await until(()=>media.boundaries.length===2,'interruptible line');
    const second = tool('say',{call_id:id,text:'Second.',interrupt:true});
    assert.match(await first,/interrupted/);
    await until(()=>media.boundaries.length===3,'operator interruption');
    assert.equal(media.flushes,1);
    media.ack();
    assert.equal(JSON.parse(await second).interrupted,true);
    const third = tool('say',{call_id:id,text:'Third.'});
    await until(()=>media.boundaries.length===4,'caller interruption');
    send({type:'input_audio_buffer.speech_started'});
    assert.match(await third,/interrupted/);
    assert.equal(media.flushes,2);
    assert(!sent.some(e=>e.type==='conversation.item.truncate'));
  });
  config.voicemailMode='always';
  await scenario(true,{},async ({media,ari,calls,id,send,sent})=>{
    await until(()=>media.boundaries.length===1,'voicemail greeting');
    assert.equal(sent[0].session.audio.input.turn_detection.create_response,false);
    assert.equal(lines[0],'Synthetic inbound. '+config.voicemailGreeting);
    media.ack('stale');
    await wait(220);
    assert.equal(ari.tones,0);
    media.ack();
    await until(()=>calls.get(id)!.transcript.some(t=>t.text.includes('Listening for a voicemail')),'beep');
    assert.equal(ari.tones,1);
    send(transcript('Synthetic message'));
    await until(()=>calls.get(id)!.transcript.some(t=>t.text==='Synthetic message'),'message');
  });
  config.voicemailMode='off';
  for (const outcome of ['warm','cold','disconnect','no-answer']) {
    const mode = outcome === 'cold' ? 'cold' : 'warm';
    await scenario(false,{handoff_on_human:mode,menu_choices:['English']},async ({ari,media,send,calls,id})=>{
      send(transcript('For English, press one. For Spanish, press two.'));
      await until(()=>ari.digits[0]==='1','menu');
      media.emit('audio',silence(200));
      send(transcript('Hello?'));
      await until(()=>media.boundaries.length===1,'human disclosure');
      assert.equal(ari.originated.length,1);
      media.ack();
      await until(()=>ari.originated.length===2,'human handoff');
      const previous=sessions.length;
      if (outcome==='no-answer') {
        ari.emit('event',{type:'ChannelDestroyed',cause:19,channel:{id:ari.originated[1]}});
        await until(()=>!!sessions[previous]?.sent.some(e=>e.type==='response.create'),'resume after no answer');
        assert.equal(calls.get(id)?.handoff?.state,'failed');
        assert.equal(calls.get(id)?.handoff?.failedReason,'no_answer');
        assert(sessions[previous].sent[0].session.tools.some((t:any)=>t.name==='take_message'));
        assert.equal(ari.originated.length,2);
        assert.equal(lines.length,1);
        return;
      }
      ari.emit('event',{type:'StasisStart',args:['handoff',id],channel:{id:ari.originated[1]}});
      if (mode==='warm') {
        await until(()=>!!sessions[previous]?.sent.some(e=>e.type==='response.create'),'owner brief');
        const socket = sessions[previous].ws;
        for (const event of [{type:'response.created'},{type:'response.output_audio.delta',item_id:'brief',delta:audio.toString('base64')},
          {type:'response.done',response:{status:'completed'}}]) socket.send(JSON.stringify(event));
        await until(()=>media.boundaries.includes('brief'),'private audio');
        media.ack('stale');
        await wait(450);
        assert.equal(calls.get(id)?.handoff?.state,'briefing');
        if (outcome==='disconnect') {
          socket.close();
          await until(()=>ari.hung.includes('out-'+id),'provider disconnect');
          // ChannelDestroyed can lag behind the hangup request.
          media.ack('brief');
          media.ack('brief');
          await wait(550);
          assert.equal(calls.get(id)?.endReason,'ai_disconnected');
          assert.equal(calls.get(id)?.handoff?.connectedAt,undefined);
          return;
        }
        media.ack('brief');
        media.ack('brief');
      }
      await until(()=>calls.get(id)?.handoff?.state==='connected','owner connected');
      assert.equal(calls.get(id)?.transcript.filter(t=>t.text.includes('left the call')).length,1);
    });
  }
  await scenario(false,{outbound_voicemail:{name:'Desk',reason:'Test',callback_number:'+447700900004'},
    callback:{purpose:'Test',permitted_actions:['confirm'],constraints:'Synthetic'}},async ({media,send,calls,id})=>{
    send(transcript('Please leave a message after the tone.'));
    media.emit('audio',Buffer.concat([tone(977,240),silence(200)]));
    await until(()=>media.boundaries.length===1,'outbound message');
    assert.match(lines[0],/^Synthetic outbound.*Desk.*Test.*4 4 7/);
    assert.equal(calls.get(id)?.outboundVoicemail?.state,'attempted');
    media.ack();
    await until(()=>calls.get(id)?.outboundVoicemail?.state==='played','outbound ack');
  });
  await scenario(false,{},async ({media,ari,id,sent,tool})=>{
    await until(()=>media.boundaries.length===1,'protected line');
    const keypad=tool('send_dtmf',{call_id:id,digits:'1'});
    await wait(60);
    assert.equal(ari.digits.length,0);
    await tool('hang_up',{call_id:id});
    assert.match(await keypad,/not confirmed|not answered/);
    media.ack();
    assert.equal(ari.digits.length,0);
    assert.equal(media.flushes,1);
    assert(!sent.some(e=>e.type==='response.create'));
  });
  await scenario(false,{},async ({media,ari,id,sent,calls})=>{
    await until(()=>media.boundaries.length===1,'unacknowledged disclosure');
    media.ack('old');
    await wait(5300);
    await until(()=>ari.hung.includes('out-'+id),'disclosure timeout');
    assert.equal(media.flushes,1);
    assert.equal(calls.get(id)?.endReason,'script_playback_failed');
    assert(!sent.some(e=>e.type==='response.create'));
  });
  fail=true;
  await scenario(false,{},async ({media,ari,sent,id,calls})=>{
    await until(()=>ari.hung.includes('out-'+id),'failed disclosure');
    assert.equal(calls.get(id)?.endReason,'script_playback_failed');
    assert.equal(media.chunks.length,0);
    assert(!sent.some(e=>e.type==='response.create'));
  });
} finally {
  for (const client of peer.clients) client.terminate();
  peer.close();
  renderer.close();
  closeStore();
}
console.log('PASS local scripts, inbound and outbound disclosure, saved greeting, MCP say, interruptions, voicemail, menus, warm and cold handoff');
