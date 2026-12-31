// No carrier, PBX or provider network access. Exercise the authenticated MCP
// entry point against a local GA Realtime peer and synthetic PCMU frames.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { silence, tone } from '../src/audio.ts';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { testDataDir } from './test-data.ts';

const peer = new WebSocketServer({host:'127.0.0.1',port:0});
await once(peer,'listening');
const port = (peer.address() as {port:number}).port;
const token = 'synthetic-operator-token-0123456789abcdef';
process.env = {
  DATA_DIR:testDataDir(), MCP_TOKEN:token, MCP_LISTEN_PORT:'0', ALLOWED_EXTENSIONS:'1001',
  MOCK_GROK_URL:'ws://127.0.0.1:'+port+'/v1/realtime', OUTBOUND_GREET_WAIT_MS:'0',
  GROK_TOOL_FORMAT:'nested', GROK_LANGUAGE_HINT:'en-US', XAI_API_KEY:'synthetic-xai',
};
const { config, parseConfig } = await import('../src/config.ts');
const { saveSettings, editProfile, reloadPreferences } = await import('../src/admin/settings.ts');
const { resolveSpeech } = await import('../src/profiles.ts');
const { database, closeStore } = await import('../src/store.ts');
const { voiceProvider } = await import('../src/voice-provider.ts');
const { OpenAISession } = await import('../src/openai.ts');
const { CallManager } = await import('../src/calls.ts');
const { startMcp } = await import('../src/mcp.ts');
const model = 'gpt-realtime-2.1-mini';
const key = 'synthetic-openai';
assert.equal(parseConfig({}).voiceProvider,'xai');
assert.throws(()=>saveSettings({VOICE_PROVIDER:'openai',GROK_MODE:'live'}),/OPENAI_API_KEY/);
assert.throws(()=>saveSettings({VOICE_PROVIDER:'openai',OPENAI_REALTIME_VOICE:'eve'}),/OpenAI voice/);
const view = saveSettings({VOICE_PROVIDER:'openai',GROK_MODE:'live',OPENAI_API_KEY:key});
assert(!JSON.stringify(view).includes(key));
closeStore();
database();
assert.equal(config.model,model);
assert.equal(config.voice,'marin');
assert.equal(config.openaiKey,key);
assert(!database().prepare("SELECT key FROM settings WHERE key='OPENAI_API_KEY'").get());
const provider = voiceProvider();
const stub = provider.create('test');
const connections:string[][] = [];
stub.connect = async (url,secret)=>{ connections.push([url,secret]); };
await provider.connect(stub,{...config,liveUrl:'wss://example.invalid'});
assert.deepEqual(connections,[['wss://api.openai.com/v1/realtime?model='+model,key]]);
assert.throws(()=>provider.connect(stub,{...config,openaiKey:''}),/OPENAI_API_KEY/);
const grok = parseConfig({GROK_MODE:'live',XAI_API_KEY:'synthetic-xai'});
await voiceProvider(grok).connect(stub,grok);
assert.deepEqual(connections[1],['wss://api.x.ai/v1/realtime?model=grok-voice-latest','synthetic-xai']);
assert.throws(()=>voiceProvider(grok).connect(stub,{...grok,liveUrl:'wss://api.openai.com/v1/realtime'}),/endpoint/);

const account = {name:'Separate',adapter:'openai',mode:'live',key:'synthetic-profile',minute:0,item:0};
const saved = editProfile({action:'saveProfile',collection:'accounts',values:account});
assert(!JSON.stringify(saved).includes(account.key));
const providerId = saved.library.accounts[0].id;
const preset = {name:'Studio',providerId,model,voice:'cedar',hint:'en',interrupt:true,delay:0};
assert.throws(()=>editProfile({action:'saveProfile',collection:'presets',values:{...preset,voice:'eve'}}),/OpenAI voice/);
const presetId = editProfile({action:'saveProfile',collection:'presets',values:preset}).library.presets[0].id;
const assistant = {name:'Desk',presetId,agentId:'',recipientId:'',inbound:'en',outbound:'en',languages:[],
  shared:false,enabled:true,disclosure:false,incomingText:'',outgoingText:'',greetings:[],
  standing:'',operator:'',background:'',owner:'',answering:''};
const profile = editProfile({action:'saveProfile',collection:'profiles',values:assistant}).library.profiles[0];
const speech = resolveSpeech(undefined,profile.id)!;
assert.equal(speech.openaiKey,account.key);
assert.equal(speech.xaiKey,'');
await voiceProvider(speech).connect(stub,speech);
assert.equal(connections[2][1],account.key);

saveSettings({GROK_MODE:'mock',DISCLOSURE_GREETING:'true'});
reloadPreferences();
let originated = 0, disconnected = false;
class FakeAri extends EventEmitter {
  connected = true;
  async req() { return []; }
  async endpoint() { return {state:'online'}; }
  async originate() { originated++; }
  async hangup() { disconnected = true; }
  async createBridge() { return {id:'bridge'}; }
  async addToBridge() {}
  async externalMediaWs() {}
  async destroyBridge() {}
}
const ari = new FakeAri();
const calls = new CallManager(ari as any);
const server = startMcp(calls,ari as any);
await once(server,'listening');
async function tool(name:string,args:object={},accessToken=token) {
  const url = 'http://127.0.0.1:'+(server.address() as {port:number}).port+'/mcp';
  const res = await fetch(url,{method:'POST',headers:{connection:'close',authorization:'Bearer '+accessToken,accept:'application/json, text/event-stream',
    'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  const body:any = await res.json();
  assert(!JSON.stringify(body).includes(key));
  return body.result.content[0].text;
}
async function until(condition:()=>boolean) {
  for (let i=0;i<200;i++) { if (condition()) return; await wait(10); }
  assert.fail('Timed out waiting for synthetic event');
}
const sent:any[] = [];
let socket:WebSocket;
peer.on('connection',(ws,req)=>{
  socket=ws;
  assert.equal(req.headers.authorization,'Bearer mock-key');
  assert.equal(req.url,'/v1/realtime?model='+model);
  ws.on('message',raw=>sent.push(JSON.parse(raw.toString())));
});
const send = (event:object)=>socket.send(JSON.stringify(event));

// Exercise the live adapter against the loopback peer only. Local ASR must
// neither enable another cloud model nor trigger duplicate speech events.
async function checkLocalTranscript() {
  let requests=0, aborted=false;
  const companion=createServer(async (req,res)=>{
    assert.equal(req.url,'/transcribe');
    assert.equal(req.headers.authorization,undefined);
    assert.equal(req.headers['content-type'],'audio/x-pcm-s16le-8000');
    for await (const _ of req) { /* drain PCMU decoded to PCM */ }
    requests++;
    if (requests===2) {
      res.on('close',()=>{ aborted=true; });
      return;
    }
    res.setHeader('content-type','text/plain; charset=utf-8');
    if (requests===3) { res.statusCode=503; res.end('Synthetic private error'); return; }
    res.end('Synthetic local text');
  }).listen(0,'127.0.0.1');
  await once(companion,'listening');
  process.env.COHERE_PORT=String((companion.address() as {port:number}).port);
  const update={type:'session.update',session:{tools:[],instructions:'Test',voice:'marin',
    audio:{input:{format:{type:'audio/pcmu'},transcription:{language_hint:'en'}},output:{format:{type:'audio/pcmu'}}}}};
  const phrase=Buffer.concat([tone(550,200),silence(800)]);
  const observed:any[]=[];
  async function open() {
    const agent=new OpenAISession('synthetic',true);
    agent.on('event',event=>observed.push(event));
    await agent.connect('ws://127.0.0.1:'+port+'/v1/realtime?model='+model,'mock-key');
    agent.send(update);
    send({type:'session.updated'});
    return agent;
  }
  let agent:InstanceType<typeof OpenAISession>|undefined;
  try {
    agent=await open();
    agent.appendAudio(phrase);
    send({type:'conversation.item.input_audio_transcription.completed',transcript:'Unexpected remote text'});
    await until(()=>observed.some(e=>e.transcript==='Synthetic local text'));
    assert.equal(agent.callerTextCurrent,true);
    agent.send(update);
    await until(()=>sent.filter(e=>e.type==='session.update').length===2);
    assert.deepEqual(observed.filter(e=>e.transcript).map(e=>e.transcript),['Synthetic local text']);
    assert(!observed.some(e=>e.type.startsWith('input_audio_buffer.speech_')));
    assert.equal(sent.filter(e=>e.type==='input_audio_buffer.append').length,1);
    assert(!JSON.stringify(sent).includes('Synthetic local text'));
    agent.appendAudio(phrase);
    assert.equal(agent.callerTextCurrent,false,'a new utterance invalidates the last result immediately');
    await until(()=>requests===2);
    agent.close();
    await until(()=>aborted && peer.clients.size===0);

    agent=await open();
    const original=console.log, warnings:string[]=[];
    try {
      console.log=(...args)=>warnings.push(args.join(' '));
      agent.appendAudio(phrase);
      await until(()=>warnings.some(line=>line.includes('Local caller transcription unavailable')));
    } finally { console.log=original; }
    assert.doesNotMatch(warnings.join(' '),/Synthetic private error|Synthetic local text|mock-key/);
    agent.appendAudio(phrase);
    await until(()=>sent.filter(e=>e.type==='input_audio_buffer.append').length===4);
    assert.equal(requests,3);
    assert.equal(agent.callerTextCurrent,false);
    assert(agent.open);
    agent.close();
    await until(()=>peer.clients.size===0);

    delete process.env.COHERE_PORT;
    agent=await open();
    agent.appendAudio(phrase);
    await until(()=>sent.filter(e=>e.type==='input_audio_buffer.append').length===5);
    assert.equal(requests,3);
    assert.equal(agent.callerTextCurrent,false);
    assert(agent.open);
    assert(sent.filter(e=>e.type==='session.update').every(e=>!('transcription' in e.session.audio.input)));
  } finally {
    agent?.close();
    delete process.env.COHERE_PORT;
    companion.close();
    companion.closeAllConnections();
  }
  await until(()=>peer.clients.size===0);
  sent.length=0;
}
try {
  await checkLocalTranscript();
  assert.equal(JSON.parse(await tool('get_system_status')).voice_provider,'openai');
  const dial = {destination:'1001',objective:'Synthetic call',confirm:true,context_pack:'synthetic-private-pack',
    contact:'synthetic-private-contact',instructions:'synthetic-private-instructions'};
  const plan = JSON.parse(await tool('preview_call',{...dial,profile_id:profile.id}));
  assert.equal(plan.candidates[0].voice,'cedar');
  assert.equal(plan.candidates[0].mode,'live');
  assert.equal(plan.candidates[0].scriptedDisclosure,false);
  assert.deepEqual(plan.candidates[0].context,['base_prompt','party_number','objective','instructions','approved_contact','context_pack']);
  assert.doesNotMatch(JSON.stringify(plan),/1001|Synthetic call|synthetic-|Desk|wss?:/);
  assert.match(await tool('preview_call',dial),/Cannot preview/);
  assert.equal(peer.clients.size,0);
  const db = database();
  db.prepare('UPDATE assistants SET agent_id=? WHERE id=?').run('assigned',profile.id);
  assert.match(await tool('preview_call',{...dial,profile_id:profile.id}),/Cannot preview/);
  assert.equal(calls.previewCall({...dial,profileId:profile.id,agentId:'assigned'}).candidates[0].voice,'cedar');
  db.prepare('UPDATE assistants SET agent_id=NULL WHERE id=?').run(profile.id);
  assert.match(await tool('make_call',dial),/scripted disclosure/);
  assert.equal(originated,0);
  const inbound = {type:'StasisStart',args:['inbound','1001','internal'],channel:{id:'in',dialplan:{exten:'1002'}}};
  ari.emit('event',inbound);
  await until(()=>disconnected);
  disconnected = false;
  saveSettings({DISCLOSURE_GREETING:'false',VOICEMAIL_MODE:'always'});
  reloadPreferences();
  ari.emit('event',inbound);
  await until(()=>disconnected);
  disconnected = false;
  saveSettings({VOICEMAIL_MODE:'off'});
  reloadPreferences();
  assert.match(await tool('make_call',{...dial,outbound_voicemail:{name:'Desk',reason:'Test'}}),/outbound voicemail/);
  assert.equal(originated,0);
  saveSettings({VOICE_GREETINGS:JSON.stringify([{id:'welcome',language:'en',direction:'outbound',text:'Hello'}])});
  reloadPreferences();
  assert.match(await tool('make_call',dial),/saved greetings/);
  assert.equal(originated,0);
  saveSettings({VOICE_GREETINGS:'[]'});
  reloadPreferences();
  saveSettings({OPENAI_REALTIME_VOICE:'cedar'});
  reloadPreferences();
  const before = JSON.parse(await tool('preview_call',dial));
  assert.equal(before.candidates[0].voice,'cedar');
  saveSettings({OPENAI_REALTIME_VOICE:'marin'});
  reloadPreferences();
  const {createMcpClient} = await import('../src/access-store.ts');
  const {saveContact} = await import('../src/phone-book.ts');
  const place = createMcpClient(config.dataDir,'Synthetic placement',['calls:place']).token;
  const read = createMcpClient(config.dataDir,'Synthetic status',['calls:read']).token;
  const unmatched = await tool('preview_call',dial,place);
  saveContact({name:'Synthetic contact',kind:'person',numbers:[{number:dial.destination}],note:'synthetic-private-note'});
  assert.equal(await tool('preview_call',dial,place),unmatched);
  assert.doesNotMatch(unmatched,/phone_book/);
  assert(calls.previewCall(dial).candidates[0].context.includes('phone_book'));
  const {call_id} = JSON.parse(await tool('make_call',dial));
  assert.equal(JSON.parse(await tool('get_call_status',{call_id})).setup_receipt,undefined);
  assert.equal(originated,1);
  ari.emit('event',{type:'StasisStart',args:['outbound',call_id],channel:{id:'out-'+call_id}});
  const audio = Buffer.alloc(160,255);
  let played = false, flushed = false;
  const media = Object.assign(new EventEmitter(),{callId:call_id,command(){},close(){},
    flush(){flushed=true;},sendAudio(buf:Buffer){played=buf.equals(audio);}});
  calls.attachMedia(media as any);
  media.emit('start');
  await until(()=>sent.length>0);
  assert.equal(sent.length,1);
  const {session} = sent[0];
  assert.equal(session.type,'realtime');
  assert.equal(session.audio.output.voice,'marin');
  assert.equal(session.audio.output.format.type,'audio/pcmu');
  assert.equal(session.audio.input.format.type,'audio/pcmu');
  assert.equal(session.audio.input.turn_detection.interrupt_response,true);
  assert(!('transcription' in session.audio.input));
  assert(session.tools.some((t:any)=>t.name==='ask_operator'));
  media.emit('audio',audio);
  send({type:'session.updated'});
  await until(()=>sent.some(e=>e.type==='input_audio_buffer.append'));
  assert.equal(sent.find(e=>e.type==='input_audio_buffer.append').audio,audio.toString('base64'));
  assert(sent.some(e=>e.type==='response.create'));
  assert.match(await tool('say',{call_id,text:'Test'}),/requires xAI/);
  send({type:'response.created'});
  send({type:'response.output_audio.delta',delta:audio.toString('base64'),item_id:'audio'});
  send({type:'input_audio_buffer.speech_started'});
  send({type:'conversation.item.input_audio_transcription.completed',transcript:'Synthetic turn'});
  const fn = {name:'ask_operator',call_id:'ask',arguments:'{"question":"Test?"}'};
  send({type:'response.function_call_arguments.done',...fn});
  send({type:'response.done',response:{status:'cancelled'}});
  await until(()=>sent.some(e=>e.type==='conversation.item.truncate'));
  assert(played && flushed);
  assert.equal(calls.pendingQuestions().length,0);
  send({type:'input_audio_buffer.speech_stopped'});
  send({type:'response.done',response:{status:'completed',output:[{type:'function_call',status:'completed',...fn}]}});
  await until(()=>sent.some(e=>e.item?.type==='function_call_output' && e.item.call_id==='ask'));
  assert.equal(calls.pendingQuestions().length,1);
  assert.equal(sent.filter(e=>e.type==='response.cancel').length,0);
  assert.equal(sent.filter(e=>e.item?.type==='force_message').length,0);
  assert(calls.get(call_id)?.transcript.some(t=>t.text==='Synthetic turn'));
  assert.equal(calls.get(call_id)?.estimatedCostUsd,null);
  assert.equal(database().prepare('SELECT count(*) AS n FROM call_costs WHERE call_id=?').get(call_id)?.n,0);
  send({type:'error',error:{message:key}});
  await until(()=>disconnected);
  assert.equal(calls.get(call_id)?.endReason,'ai_disconnected');
  assert(!JSON.stringify(calls.get(call_id)).includes(key));
  ari.emit('event',{ type:'ChannelDestroyed',cause:16,channel:{id:'out-'+call_id} });
  await until(()=>!!calls.get(call_id)?.endedAt);
  const receipt = JSON.parse(await tool('get_call_status',{call_id})).setup_receipt;
  assert.equal(receipt.selected.voice,'marin');
  assert.equal(receipt.sessionSubmitted.voice,session.audio.output.voice);
  assert.equal(receipt.sessionSubmitted.model,model);
  assert.equal(receipt.sessionSubmitted.mode,'mock');
  assert.equal(receipt.sessionUpdateObserved,true);
  assert.doesNotMatch(JSON.stringify(receipt),/1001|Synthetic call|synthetic-|Desk|wss?:/);
  const row = database().prepare('SELECT metadata FROM call_records WHERE id=?').get(call_id);
  const ownerReceipt = JSON.parse(String(row?.metadata)).setupReceipt;
  assert(ownerReceipt.selected.context.includes('phone_book'));
  assert(ownerReceipt.sessionSubmitted.context.includes('phone_book'));
  assert.doesNotMatch(JSON.stringify(receipt),/phone_book/);
  assert.deepEqual(JSON.parse(await tool('get_call_status',{call_id},read)).setup_receipt,receipt);
  const {pruneHistory,writeCall} = await import('../src/history-schema.ts');
  // Persist a second fixture without a directory match and compare the entire receipt.
  const other = 'call_20260101000000_abcdef';
  const plain = JSON.parse(unmatched).candidates[0];
  writeCall(db,{id:other,direction:'outbound',status:'completed',createdAt:new Date().toISOString(),
    endedAt:new Date().toISOString(),setupReceipt:{selected:plain,sessionSubmitted:plain,sessionUpdateObserved:true}},null);
  assert.deepEqual(JSON.parse(await tool('get_call_status',{call_id:other},read)).setup_receipt,receipt);
  db.prepare('UPDATE retention_policy SET history_days=1').run();
  pruneHistory(db,Date.now()+2*86400000);
  assert.equal(db.prepare('SELECT metadata FROM call_records WHERE id=?').get(call_id),undefined);
} finally {
  await calls.shutdown();
  server.close();
  for (const client of peer.clients) client.terminate();
  peer.close();
  closeStore();
}
console.log('PASS OpenAI settings, account isolation, authenticated MCP, PCMU, tools, interruption and disconnect');
