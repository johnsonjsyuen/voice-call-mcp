// Real MCP and Realtime sockets on loopback, fake Asterisk and Kokoro.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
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
const { queueGreeting } = await import('../src/answer-detector.ts');
const { createMcpClient, revokeMcpClient } = await import('../src/access-store.ts');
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
  creatingHold?: () => Promise<void>;
  async createBridge(id:string) {
    if (id.endsWith('-hold')) await this.creatingHold?.();
    return {id};
  }
  joiningOwner?: () => Promise<void>;
  callerBridge?: string;
  async addToBridge(bridge:string,channel:string) {
    if (channel.startsWith('out-')) this.callerBridge=bridge;
    if (channel.startsWith('owner-')) await this.joiningOwner?.();
  }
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
  sent:any[]; send:(event:object)=>void; tool:(name:string,args:object,bearer?:string)=>Promise<string>;
})=>Promise<void>) {
  const ari = new Ari();
  const calls = new CallManager(ari as any);
  const server = startMcp(calls,ari as any);
  await once(server,'listening');
  async function tool(name:string,args:object,bearer=token) {
    const res = await fetch('http://127.0.0.1:'+port(server)+'/mcp',{
      method:'POST',headers:{connection:'close',authorization:'Bearer '+bearer,accept:'application/json, text/event-stream',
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
      const {call_id:id,call_mode} = JSON.parse(result);
      assert.equal(call_mode,'call_mode' in extra ? extra.call_mode : 'conversation');
      ari.emit('event',{type:'StasisStart',args:['outbound',id],channel:{id:'out-'+id}});
    }
    await until(()=>!!ari.mediaId,'media setup');
    const media = new Media();
    media.callId = ari.mediaId;
    calls.attachMedia(media as any);
    const join = () => ari.emit('event',{type:'StasisStart',args:[],channel:{id:'media-'+ari.mediaId}});
    if ('call_mode' in extra && extra.call_mode==='listen') { join(); await wait(10); }
    media.emit('start');
    if ('call_mode' in extra && extra.call_mode==='playback') {
      await wait(40);
      assert.equal(media.chunks.length,0,'no audio until ARI joins the media channel');
      assert.equal(lines.length,0);
      join();
      await run({ari,media,calls,id:ari.mediaId,sent:[],send:()=>assert.fail('Unexpected voice session'),tool});
      assert.equal(sessions.length,before,'playback never opens a provider socket');
      return;
    }
    await until(()=>!!sessions[before]?.sent.length,'session');
    const {ws,sent} = sessions[before];
    const send = (event:object)=>ws.send(Buffer.isBuffer(event) ? event : JSON.stringify(event));
    await run({ari,media,calls,id:ari.mediaId,sent,send,tool});
  } finally {
    await calls.shutdown();
    server.close();
  }
}
const transcript = (text:string)=>({type:'conversation.item.input_audio_transcription.completed',transcript:text});
try {
  config.greetings=[{id:'hello',language:'en',direction:'outbound',text:'Exact greeting.'}];
  const clip = tone(720,300);
  mkdirSync(config.dataDir+'/recordings',{recursive:true});
  writeFileSync(config.dataDir+'/recordings/approved.ulaw',clip);
  writeFileSync(config.dataDir+'/recordings/silent.ulaw',silence(200));
  writeFileSync(config.dataDir+'/recordings/short.ulaw',tone(500,80));
  {
    const ari = new Ari();
    const calls = new CallManager(ari as any);
    const playback = {destination:'1001',objective:'Synthetic',confirm:true,callMode:'playback',recordingId:'approved'} as const;
    const plan = calls.previewCall(playback);
    assert.equal(plan.call_mode,'playback');
    assert.equal(plan.after_playback,'hangup');
    assert.deepEqual(plan.candidates[0].context,[]);
    assert(!JSON.stringify(plan).includes('approved'));
    for (const invalid of [
      {confirm:false}, {recordingId:undefined}, {recordingId:'../approved'}, {recordingId:'missing'},
      {recordingId:'silent'}, {recordingId:'short'}, {announcement:'Conflicting line.'}, {callMode:'conversation'}, {handoffOnHuman:'cold'},
      {callMode:'listen',afterPlayback:'cold'}, {afterPlayback:'cold',calleeIsOwner:true},
    ] as const) await assert.rejects(calls.makeCall({...playback,...invalid}));
    const modes = config.handoffAllowedModes;
    config.handoffAllowedModes=[];
    await assert.rejects(calls.makeCall({...playback,afterPlayback:'cold'}));
    config.handoffAllowedModes=modes;
    delete process.env.KOKORO_PORT;
    await assert.rejects(calls.makeCall(playback),'the configured disclosure requires a renderer');
    process.env.KOKORO_PORT=String(port(renderer));
    assert.equal(ari.originated.length,0);
    await calls.shutdown();
  }
  await scenario(false,{call_mode:'playback',recording_id:'approved'},async ({media,ari,id,calls})=>{
    await until(()=>media.boundaries.length===1,'local disclosure');
    assert.deepEqual(lines,['Synthetic outbound.']);
    media.ack();
    await until(()=>media.boundaries.length===2,'recording');
    assert.deepEqual(Buffer.concat(media.chunks.slice(1)),clip);
    await assert.rejects(calls.say(id,'Unexpected.'));
    await assert.rejects(calls.handoff(id,{mode:'cold'}));
    media.emit('audio',audio);
    media.ack('stale');
    await wait(40);
    assert.equal(media.flushes,0);
    assert.equal(ari.hung.length,0);
    media.ack();
    await until(()=>ari.hung.includes('out-'+id),'playback hangup');
    assert.equal(calls.get(id)?.endReason,'playback_complete');
  });
  await scenario(false,{call_mode:'listen',recording_id:'approved'},async ({media,sent,send,calls,id,ari})=>{
    await until(()=>media.boundaries.length===1,'listen disclosure');
    media.emit('audio',audio);
    await wait(40);
    assert(!sent.some(e=>e.type==='input_audio_buffer.append'));
    media.ack();
    await until(()=>media.boundaries.length===2,'listen announcement');
    media.emit('audio',audio);
    await until(()=>sent.some(e=>e.type==='input_audio_buffer.append'),'listen during announcement');
    send({type:'input_audio_buffer.speech_started'});
    send(transcript('Synthetic interruption.'));
    await until(()=>calls.get(id)!.transcript.some(t=>t.role==='caller'),'monitor during recording');
    assert.equal(media.flushes,0);
    media.ack();
    assert.equal(ari.hung.length,0);
  });
  config.disclosureGreeting=false;

  for (const recording of ['Thank you for waiting.', 'Hello, please press 0.', 'Your call is important.',
    'Leave a message after the tone.', 'Is that correct?', 'How can I help you? Press one for sales.']) {
    assert.equal(queueGreeting(recording), false);
  }
  assert(queueGreeting('Hello, how may I help you?'));
  assert(queueGreeting('How may I assist you today?'));
  assert(queueGreeting('Thanks for holding, Sam speaking. How can I help you today?'));

  // Drive a mixed menu over the actual MCP, media and transcription interfaces.
  await scenario(false,{call_mode:'listen'},async ({id,send,media,calls,ari,tool,sent})=>{
    const call_id=id;
    const arm={call_id,on_human:'cold_handoff',confirm:true};
    let cursor=0;
    async function prompt(text:string) {
      const input=tool('get_call_transcript',{call_id,since_index:cursor,roles:['caller'],timeout_s:2});
      send(transcript(text));
      const batch=JSON.parse(await input);
      assert.equal(batch.entries.length,1);
      assert.equal(batch.entries[0].text,text);
      cursor=batch.next_index;
    }
    await prompt('For an existing account, press 1.');
    assert.equal(JSON.parse(await tool('send_dtmf',{call_id,digits:'1'})).sent,'1');
    await prompt('What is your request?');
    const spoken=tool('say',{call_id,text:'Update my details.'});
    await until(()=>media.boundaries.length===1,'menu speech');
    media.ack();
    assert.equal(JSON.parse(await spoken).said,'Update my details.');
    for (const text of ['Is that correct?', 'Enter your reference followed by hash.']) await prompt(text);
    await tool('send_dtmf',{call_id,digits:'#'});
    await prompt('No reference received. For assistance, press 6.');
    await tool('send_dtmf',{call_id,digits:'6'});
    await prompt('Please enter your postcode.');
    await prompt('Please remain on the line.');
    assert.deepEqual(ari.digits,['1','#','6']);
    assert.deepEqual(lines,['Update my details.']);
    assert.match(await tool('wait_for_human',{...arm,confirm:false}),/confirm=true/);
    const {next_seq}=JSON.parse(await tool('wait_for_human',arm));
    assert.equal(JSON.parse(await tool('get_call_status',{call_id})).waiting_for_human,true);
    assert.match(await tool('wait_for_human',arm),/Already waiting/);
    assert.match(await tool('say',{call_id,text:'Yes.'}),/Cancel pending/);
    assert.match(await tool('handoff_call',{call_id,mode:'cold'}),/Cancel pending/);
    assert.match(await tool('send_dtmf',{call_id,digits:'0'}),/Cancel any pending/);
    await prompt('Hello.');
    send({type:'input_audio_buffer.speech_started',item_id:'announcement'});
    send({...transcript('Hello?'),item_id:'previous'});
    send({type:'input_audio_buffer.speech_stopped',item_id:'announcement'});
    send({...transcript('Thank you for waiting.'),item_id:'announcement'});
    send({...transcript('Hello?'),item_id:'previous'});
    await wait(1000);
    assert.equal(ari.originated.length,1,'no owner ring for a split announcement');
    const progress=tool('wait_for_call_event',{call_id,since_seq:next_seq,timeout_s:3});
    send({type:'input_audio_buffer.speech_started',item_id:'greeting'});
    send({type:'input_audio_buffer.speech_stopped',item_id:'greeting'});
    send({...transcript('This is Sam speaking.'),item_id:'greeting'});
    await until(()=>ari.originated.length===2,'queued transfer');
    assert.equal(JSON.parse(await progress).events[0].handoff_status,'ringing');
    assert.equal(calls.waitingForHuman(id),false);
    assert.match(await tool('wait_for_human',{call_id,on_human:'cancel'}),/No pending/);
    send(transcript('Hello?'));
    ari.emit('event',{type:'StasisStart',args:['handoff',id],channel:{id:ari.originated[1]}});
    await until(()=>calls.get(id)?.handoff?.state==='connected','queue transfer connected');
    assert.equal(ari.originated.length,2);
    assert(!sent.some(e=>e.type==='response.create'));
  });

  // A queue announcement can be transcribed before the preceding greeting.
  // Neither the first approval nor a renewed one may act on the older turn.
  await scenario(false,{call_mode:'listen'},async ({id,send,ari,tool,calls})=>{
    const call_id=id;
    const arm={call_id,on_human:'cold_handoff',confirm:true};
    function turn(item_id:string) {
      send({type:'input_audio_buffer.speech_started',item_id});
      send({type:'input_audio_buffer.speech_stopped',item_id});
    }
    for (const phase of ['initial','renewed']) {
      turn('old-'+phase);
      turn('queue-'+phase);
      send({...transcript('Please remain on the line.'),item_id:'queue-'+phase});
      await until(()=>calls.get(id)?.transcript.at(-1)?.text==='Please remain on the line.','newer announcement');
      if (phase==='renewed') {
        assert.equal(JSON.parse(await tool('wait_for_human',{call_id,on_human:'cancel'})).status,'cancelled');
      }
      const {next_seq}=JSON.parse(await tool('wait_for_human',arm));
      // The last pre-arm item must also stay ineligible, even if replayed.
      send({...transcript('Hi.'),item_id:'queue-'+phase});
      send({...transcript('Hello?'),item_id:'old-'+phase});
      await until(()=>calls.get(id)?.transcript.at(-1)?.text==='Hello?','delayed greeting');
      const events=JSON.parse(await tool('wait_for_call_event',{call_id,since_seq:next_seq,timeout_s:1.1}));
      assert.equal(events.timed_out,true,'no transfer from a greeting before '+phase+' approval');
      assert.equal(ari.originated.length,1);
      assert(calls.waitingForHuman(id));
    }
    // Two missing IDs cannot establish that a late transcript belongs to this turn.
    const since_seq=calls.eventSeq;
    send({type:'input_audio_buffer.speech_started'});
    send({type:'input_audio_buffer.speech_stopped'});
    send(transcript('Hi.'));
    await until(()=>calls.get(id)?.transcript.at(-1)?.text==='Hi.','untagged transcript');
    assert.equal(JSON.parse(await tool('wait_for_call_event',{call_id,since_seq,timeout_s:1.1})).timed_out,true);
    assert.equal(ari.originated.length,1);
    turn('fresh');
    send({...transcript('This is Sam speaking.'),item_id:'fresh'});
    await until(()=>ari.originated.length===2,'fresh greeting after rearming');
  });

  for (const stop of ['hang_up','revoke']) {
    await scenario(false,{call_mode:'listen'},async ({id,send,ari,tool,calls,media,sent})=>{
      let release: (() => void) | undefined;
      ari.creatingHold=()=>new Promise<void>(resolve=>{ release=resolve; });
      const call_id=id;
      const arm={call_id,on_human:'cold_handoff',confirm:true};
      const callerBridge=ari.callerBridge;
      assert(callerBridge);
      if (stop==='hang_up') {
        const limited=createMcpClient(config.dataDir,'Synthetic control',['calls:control']);
        assert.match(await tool('wait_for_human',arm,limited.token),/not found/i);
      }
      const {token:bearer,client}=createMcpClient(config.dataDir,'Synthetic hold '+stop,['calls:control','calls:transcript']);
      assert.equal(JSON.parse(await tool('wait_for_human',arm,bearer)).status,'waiting');
      send(transcript('Hello?'));
      await until(()=>!!release,'hold setup');
      assert.equal(calls.get(id)?.handoff?.state,'ringing');
      if (stop==='hang_up') await tool('hang_up',{call_id});
      else assert(revokeMcpClient(config.dataDir,client.id));
      release!();
      if (stop==='revoke') {
        await until(()=>ari.originated.length>1 || calls.get(id)?.handoff?.state==='failed','revoked hold released');
        assert.equal(ari.originated.length,1,'no owner dial after revocation');
        assert.equal(calls.get(id)?.handoff?.failedReason,'access_revoked');
        assert.equal(ari.callerBridge,callerBridge,'caller returned to original bridge');
        assert.equal(calls.get(id)?.status,'answered');
        assert(!ari.hung.includes('out-'+id));
        media.emit('audio',audio);
        await until(()=>sent.some(e=>e.type==='input_audio_buffer.append'),'listening resumed after revocation');
        const sinceSeq=calls.eventSeq;
        await calls.shutdown();
        const end=await calls.waitForEvents({callId:id,sinceSeq,timeoutMs:100,wake:'any'});
        assert(!end.events.some(e=>e.handoff_status==='unanswered_message'),'no missed ring when the owner was never dialled');
      } else await wait(50);
      assert.equal(ari.originated.length,1,'no dial after '+stop+' during hold setup');
    });
  }

  for (const stop of ['cancel','hang_up','revoke']) {
    await scenario(false,{call_mode:'listen'},async ({id,send,calls,ari,tool})=>{
      const {token:bearer,client}=createMcpClient(config.dataDir,'Synthetic '+stop,['calls:control','calls:transcript']);
      const call_id=id;
      const arm={call_id,on_human:'cold_handoff',confirm:true};
      const rt=calls.calls.get(id)!;
      rt.listeningAgentId='another-agent';
      assert.match(await tool('wait_for_human',arm,bearer),/unavailable/);
      rt.listeningAgentId=undefined;
      assert.equal(JSON.parse(await tool('wait_for_human',arm,bearer)).status,'waiting');
      send(transcript('Hello?'));
      await until(()=>!!rt.humanWait?.timer,'pending human greeting');
      if (stop==='cancel') {
        assert.equal(JSON.parse(await tool('wait_for_human',{call_id,on_human:'cancel'},bearer)).status,'cancelled');
        assert.equal(JSON.parse(await tool('send_dtmf',{call_id,digits:'0'})).sent,'0');
      } else if (stop==='hang_up') {
        await tool('hang_up',{call_id});
        assert(ari.hung.includes('out-'+id));
      } else {
        assert(revokeMcpClient(config.dataDir,client.id));
      }
      assert.equal(calls.waitingForHuman(id),false);
      await wait(950);
      assert.equal(ari.originated.length,1,'no transfer after '+stop);
    });
  }
  await scenario(false,{call_mode:'listen'},async ({media,sent,send,calls,id,ari})=>{
    media.emit('audio',audio);
    ari.emit('event',{type:'ChannelDestroyed',channel:{id:'out-'+id},cause:16});
    await until(()=>sent.filter(e=>e.type==='input_audio_buffer.append').length===2,'final silence');
    send(transcript('Final synthetic utterance.'));
    await until(()=>calls.get(id)?.status==='completed','drained call');
    assert(calls.get(id)?.transcript.some(t=>t.text==='Final synthetic utterance.'));
  });
  delete process.env.KOKORO_PORT;
  await scenario(false,{call_mode:'playback',recording_id:'approved',after_playback:'cold'},async ({media,ari,id,tool})=>{
    await until(()=>media.boundaries.length===1,'recording without renderer');
    assert.deepEqual(Buffer.concat(media.chunks),clip);
    await tool('hang_up',{call_id:id});
    media.ack();
    await wait(40);
    assert.equal(ari.originated.length,1,'late acknowledgement cannot transfer a cancelled call');
    assert.equal(media.flushes,1);
  });
  process.env.KOKORO_PORT=String(port(renderer));
  fail=true;
  await scenario(false,{call_mode:'playback',announcement:'Approved line.',after_playback:'cold'},async ({media,ari,calls,id})=>{
    await until(()=>ari.hung.includes('out-'+id),'failed announcement');
    assert.equal(calls.get(id)?.endReason,'script_playback_failed');
    assert.equal(ari.originated.length,1);
    assert.equal(media.chunks.length,0);
  });
  fail=false;
  for (const answered of [true,false]) {
    await scenario(false,{call_mode:'playback',announcement:'Approved line.',after_playback:'cold'},async ({media,ari,calls,id})=>{
      await until(()=>media.boundaries.length===1,'announcement');
      assert.deepEqual(lines,['Approved line.']);
      assert.equal(ari.originated.length,1);
      media.ack();
      await until(()=>ari.originated.length===2,'cold transfer');
      assert.equal(calls.get(id)?.handoff?.mode,'cold');
      const channel={id:ari.originated[1]};
      if (answered) {
        ari.emit('event',{type:'StasisStart',args:['handoff',id],channel});
        await until(()=>calls.get(id)?.handoff?.state==='connected','owner connected');
      } else {
        ari.emit('event',{type:'ChannelDestroyed',cause:19,channel});
        await until(()=>ari.hung.includes('out-'+id),'unanswered transfer ends playback call');
      }
      assert.equal(media.boundaries.length,1);
    });
  }
  for (const provider of ['openai','xai']) {
    config.voiceProvider=provider;
    await scenario(false,{call_mode:'listen'},async ({media,ari,calls,id,send,sent,tool})=>{
      const session=sent[0].session;
      assert.deepEqual(session.tools,[]);
      assert(!session.instructions.includes('Synthetic'));
      if (provider==='openai') assert.equal(session.audio.input.turn_detection.create_response,false);
      media.emit('audio',audio);
      await until(()=>sent.some(e=>e.type==='input_audio_buffer.append'),'caller audio');
      send({type:'response.created'});
      send({type:'response.output_audio.delta',item_id:'unwanted',delta:audio.toString('base64')});
      send(audio);
      const action={type:'function_call',call_id:'ignore',name:'end_call',arguments:'{}'};
      send({...action,type:'response.function_call_arguments.done'});
      send({type:'response.done',response:{status:'completed',output:[action]}});
      send(transcript('Synthetic caller.'));
      await until(()=>calls.get(id)!.transcript.some(t=>t.role==='caller' && t.text==='Synthetic caller.'),'listen transcript');
      assert.equal(media.chunks.length,0);
      assert.equal(ari.hung.length,0);
      await assert.rejects(calls.handoff(id,{mode:'warm'}));
      assert.throws(()=>calls.updateContext(id,{instructions:'Speak now.'}));
      const reply=tool('say',{call_id:id,text:'Operator line.'});
      await until(()=>media.boundaries.length===1,'operator line');
      media.ack();
      assert.equal(JSON.parse(await reply).said,'Operator line.');
      assert.deepEqual(lines,['Operator line.']);
      await calls.handoff(id,{mode:'cold'});
      await until(()=>ari.originated.length===2,'silent operator transfer');
      ari.emit('event',{type:'ChannelDestroyed',cause:19,channel:{id:ari.originated[1]}});
      await until(()=>calls.get(id)?.handoff?.state==='failed','unanswered operator transfer');
      send(transcript('Still here.'));
      await until(()=>calls.get(id)!.transcript.some(t=>t.text==='Still here.'),'listening resumed');
      assert(!ari.hung.includes('out-'+id));
      assert.equal(media.boundaries.length,1);
      assert(!sent.some(e=>['response.create','conversation.item.create'].includes(e.type)));
      const inputs = () => sent.filter(e=>e.type==='input_audio_buffer.append').length;
      media.emit('audio',audio);
      await until(()=>inputs()===2,'caller audio restored after missed transfer');
      let joining = false;
      let release!: () => void;
      ari.joiningOwner = () => new Promise<void>(resolve => { joining = true; release = resolve; });
      await calls.handoff(id,{mode:'cold'});
      ari.emit('event',{type:'StasisStart',args:['handoff',id],channel:{id:ari.originated[2]}});
      await until(()=>joining,'joining owner');
      media.emit('audio',audio);
      await wait(40);
      assert.equal(inputs(),2,'owner audio stays out of the transcription session');
      release();
      await until(()=>calls.get(id)?.handoff?.state==='connected','listen transfer connected');
    });
  }
  config.voiceProvider='openai';
  config.disclosureGreeting=true;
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
console.log('PASS playback, listen, local scripts, inbound and outbound disclosure, saved greeting, MCP say, interruptions, voicemail, menus, warm and cold handoff');
