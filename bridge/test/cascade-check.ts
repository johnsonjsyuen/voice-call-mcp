// Real authenticated MCP, synthetic ARI, PCMU and loopback companions.
// Only the loopback MCP URL can reach the network via fetch.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http, { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { tone, silence, decode, goertzel } from '../src/audio.ts';
import { testDataDir } from './test-data.ts';


const token='synthetic-operator-token-0123456789abcdef';
const key='synthetic-openrouter';
const spoken:string[]=[], pcm:Buffer[]=[];
let fail=false;
function companion(asr:boolean) {
  return createServer(async(req,res)=>{
    assert.equal(req.url,asr?'/transcribe':'/render');
    assert.equal(req.headers.authorization,undefined);
    const parts=[];
    for await (const chunk of req) parts.push(chunk);
    const bytes=Buffer.concat(parts);
    if (asr) pcm.push(bytes); else spoken.push(bytes.toString());
    const data=asr ? Buffer.from('Synthetic caller') : Buffer.from(decode(tone(700,200)).buffer);
    res.writeHead(fail ? 500 : 200,{'content-length':data.length,
      'content-type':asr?'text/plain; charset=utf-8':'audio/x-pcm-s16le-8000'});
    res.end(data);
  }).listen(0,'127.0.0.1');
}
const asr=companion(true),tts=companion(false);
await Promise.all([once(asr,'listening'),once(tts,'listening')]);
const port=(server:{address:()=>any})=>String(server.address().port);
process.env={DATA_DIR:testDataDir(),MCP_TOKEN:token,MCP_LISTEN_PORT:'0',ALLOWED_EXTENSIONS:'1001',
  KOKORO_PORT:port(tts),COHERE_PORT:port(asr),XAI_API_KEY:'other-secret',OPENAI_API_KEY:'another-secret',
  DISCLOSURE_GREETING:'true',DISCLOSURE_TEXT:'Synthetic disclosure.',OUTBOUND_GREET_WAIT_MS:'0'};
const {Cascade}=await import('../src/cascade.ts');
const {saveSettings,reloadPreferences}=await import('../src/admin/settings.ts');
const {database,closeStore}=await import('../src/store.ts');
const {config}=await import('../src/config.ts');
const {voiceProvider}=await import('../src/voice-provider.ts');
const {CallManager}=await import('../src/calls.ts');
const {startMcp}=await import('../src/mcp.ts');
assert.throws(()=>saveSettings({VOICE_PROVIDER:'local',GROK_MODE:'live'}),/OPENROUTER_API_KEY/);
const view=saveSettings({VOICE_PROVIDER:'local',GROK_MODE:'live',OPENROUTER_API_KEY:key});
assert(!JSON.stringify(view).includes(key));
reloadPreferences();
assert.equal(config.routerKey,key);
assert.equal(config.model,'google/gemini-3.1-flash-lite');
assert(!database().prepare("SELECT key FROM settings WHERE key='OPENROUTER_API_KEY'").get());

class Ari extends EventEmitter {
  connected=true;
  digits:string[]=[];
  hung:string[]=[];
  mediaId='';
  async req(){return [];}
  async originate(){}
  async hangup(id:string){this.hung.push(id);}
  async sendDtmf(_:string,d:string){this.digits.push(d);}
  async createBridge(){return {id:'bridge'};}
  async addToBridge(){}
  async destroyBridge(){}
  async externalMediaWs({callId}:{callId:string}){this.mediaId=callId;}
}
const ari=new Ari(),calls=new CallManager(ari as any);
const server=startMcp(calls,ari as any);
await once(server,'listening');
const url='http://127.0.0.1:'+port(server)+'/mcp';
async function tool(name:string,args:object={}) {
  const res=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,connection:'close',
    accept:'application/json, text/event-stream','content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  const body:any=await res.json();
  assert(!JSON.stringify(body).includes(key));
  return body.result.content[0].text;
}
async function until(check:()=>boolean) {
  for(let i=0;i<400;i++){if(check())return;await wait(10);}
  assert.fail('Synthetic turn timeout');
}
const line=(delta:object,finish_reason:string|null=null)=>
  'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\r\n\r\n';
const done='data: [DONE]\n\n';
const speech=line({content:'Hello'})+line({content:' there.'},'stop')+done;
const action=(name='send_dtmf',id='id1',digit='1')=>
  line({tool_calls:[{index:0,id,type:'function',function:{name,arguments:'{"digi'}}]})+
  line({tool_calls:[{index:0,function:{arguments:'ts":"'+digit+'"}'}}]},'tool_calls')+done;
const requests:any[]=[];
let replies=[speech,action(),speech];
let pause=false;
const original=globalThis.fetch;
globalThis.fetch=async(input,options)=>{
  if (String(input)===url) return original(input,options);
  assert.equal(input,'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(options?.redirect,'error');
  assert.equal(new Headers(options?.headers).get('authorization'),'Bearer '+key);
  const raw=String(options?.body);
  assert(!/other-secret|another-secret|1001|pcmu|input_audio|base64|Synthetic disclosure/i.test(raw));
  const body=JSON.parse(raw);
  assert(body.messages.every((m:any)=>typeof m.content==='string'));
  requests.push(body);
  const data=replies.shift()!;
  if (pause) await wait(150); // Even a transport ignoring cancellation must not dispatch.
  const stream=new ReadableStream({start(c){
    for(let i=0;i<data.length;i+=7)c.enqueue(Buffer.from(data.slice(i,i+7)));
    c.close();
  }});
  return new Response(stream,{headers:{'content-type':'text/event-stream'}});
};
const dial={destination:'1001',objective:'Synthetic check',confirm:true};
async function begin(){
  const {call_id}=JSON.parse(await tool('make_call',dial));
  ari.emit('event',{type:'StasisStart',args:['outbound',call_id],channel:{id:'out-'+call_id}});
  await until(()=>ari.mediaId===call_id);
  const audio:Buffer[]=[];
  const media=Object.assign(new EventEmitter(),{callId:call_id,close(){},flush(){},
    command(cmd:string,p:object){
      if (cmd==='STOP_MEDIA_BUFFERING') setImmediate(()=>media.emit('control',{event:'MEDIA_BUFFERING_COMPLETED',...p}));
    },sendAudio(data:Buffer){audio.push(data);}});
  calls.attachMedia(media as any);
  media.emit('start');
  return {media,audio,call_id};
}
try {
  assert.equal(JSON.parse(await tool('get_system_status')).voice_provider,'local');
  assert.match(await tool('make_call',{...dial,context_pack:'omit'}),/objective and instructions/);
  const {media,audio,call_id}=await begin();
  await until(()=>audio.length===2);
  assert.deepEqual(spoken,['Synthetic disclosure.','Hello there.']);
  assert(goertzel(audio[1],700)>1500);
  const inbound=Buffer.concat([tone(400,400),silence(540)]);
  for(let i=0;i<inbound.length;i+=97)media.emit('audio',inbound.subarray(i,i+97));
  await until(()=>audio.length===3);
  assert.equal(pcm[0].readInt16LE(2),decode(inbound)[1]);
  assert.equal(pcm[0].length,900*16);
  assert.deepEqual(ari.digits,['1']);
  assert.match(JSON.stringify(requests[1].messages),/Synthetic caller/);
  assert.match(JSON.stringify(requests[2].messages),/Bridge result/);
  assert.equal(calls.get(call_id)?.estimatedCostUsd,null);
  await tool('hang_up',{call_id});
  ari.emit('event',{type:'StasisEnd',channel:{id:'out-'+call_id}});
  await until(()=>calls.get(call_id)?.status==='completed');
  fail=true;
  const second=await begin();
  await until(()=>ari.hung.includes('out-'+second.call_id));
  assert.equal(calls.get(second.call_id)?.endReason,'script_playback_failed');
  assert.equal(requests.length,3);
  fail=false;

  const tools=[{name:'send_dtmf',parameters:{type:'object',properties:{digits:{type:'string'}},required:['digits']}}];
  const events:any[]=[];
  async function session() {
    const s=new Cascade(false);
    await s.connect('',key);
    s.on('event',e=>events.push(e));
    s.send({type:'session.update',session:{instructions:'Test',tools}});
    return s;
  }
  for(const bad of [action('unoffered'),action('send_dtmf','bad','A'),action().replace(done,''),action()+action()]){
    const s=await session();
    replies=[bad];
    s.send({type:'response.create'});
    await until(()=>s.closed);
  }
  const s=await session();
  replies=[action()];
  pause=true;
  s.send({type:'response.create'});
  s.appendAudio(tone(400,100));
  await wait(220);
  assert(!events.some(e=>e.type==='response.function_call_arguments.done'));
  s.close();
  pause=false;
  const duplicate=await session();
  replies=[action(),action()];
  duplicate.send({type:'response.create'});
  await until(()=>events.some(e=>e.call_id==='id1'));
  duplicate.send({type:'response.create'});
  await until(()=>duplicate.closed);
  assert.equal(events.filter(e=>e.call_id==='id1').length,1);
  const repeated=await session();
  replies=[action('send_dtmf','first'),action('send_dtmf','another')];
  repeated.send({type:'response.create'});
  await until(()=>events.some(e=>e.call_id==='first'));
  repeated.send({type:'response.create'});
  await until(()=>repeated.closed);
  assert(!events.some(e=>e.call_id==='another'));
  const count=requests.length;
  const pi={...config,voiceProvider:'local-pi'};
  const adapter=voiceProvider(pi), isolated=adapter.create('Pi');
  for (const id of ['xai','openai']) {
    const foreign={...config,voiceProvider:id};
    assert.throws(()=>voiceProvider(foreign).connect(isolated,foreign));
  }
  let secret='unexpected';
  isolated.connect=async(_,k)=>{secret=k;};
  await adapter.connect(isolated,pi);
  assert.equal(secret,'');
  // Substitute just the Unix socket transport (unavailable on some CI hosts).
  // Leave ASR, Pi request serialization, Kokoro and all turn guards in place.
  let piRequests=0;
  const fakePi=createServer(async(req,res)=>{
    assert.equal(req.url,'/turn');
    assert(!req.headers.authorization);
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const messages=JSON.parse(Buffer.concat(chunks).toString());
    assert(messages.every((m:any)=>typeof m.content==='string' && !m.content.includes(key)));
    assert.equal(messages.at(-1).content,'Caller: Synthetic caller');
    piRequests++;
    const text='Pi speech';
    res.writeHead(piRequests===1 ? 200 : 503,{'content-type':'text/plain; charset=utf-8','content-length':text.length});
    res.end(text);
  }).listen(0,'127.0.0.1');
  await once(fakePi,'listening');
  const send=http.request;
  mock.method(http,'request',(options:any,cb:any)=>{
    if (!options.socketPath) return send(options,cb);
    assert.equal(options.socketPath,'/run/voice-pi/pi.sock');
    return send({...options,socketPath:undefined,hostname:'127.0.0.1',port:port(fakePi)},cb);
  });
  syncBuiltinESMExports();
  try {
    for(const failure of [false,true]){
      const current=adapter.create('test');
      await adapter.connect(current,pi);
      const out:any[]=[];
      current.on('event',e=>out.push(e));
      current.send({type:'session.update',session:{instructions:'Test',tools}});
      current.appendAudio(inbound);
      await until(()=>failure ? current.closed : out.some(e=>e.type==='response.done'));
      assert.equal(out.some(e=>e.type==='response.output_audio.delta'),!failure);
      assert(!out.some(e=>e.call_id));
      current.close();
    }
    assert.equal(piRequests,2);
    assert.equal(spoken.at(-1),'Pi speech');
  } finally { mock.restoreAll(); syncBuiltinESMExports(); fakePi.close(); }
  saveSettings({VOICE_PROVIDER:'local-pi'});
  reloadPreferences();
  const status=JSON.parse(await tool('get_system_status'));
  assert.equal(status.voice_provider,'local-pi');
  assert.equal(status.live_key_present,false);
  assert.equal(requests.length,count);
} finally {
  globalThis.fetch=original;
  await calls.shutdown();server.close();asr.close();tts.close();closeStore();
}
console.log('PASS local speech through MCP, PCMU, disclosure guard, SSE, tool validation, cancellation and credential isolation');
