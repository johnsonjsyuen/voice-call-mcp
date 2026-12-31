// Authenticated MCP with synthetic endpoints and a loopback-only speech renderer.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { testDataDir } from './test-data.ts';
import type { Ari } from '../src/ari.ts';

const token = 'synthetic-operator-preflight-token';
process.env = {
  DATA_DIR:testDataDir(), MCP_TOKEN:token, MCP_LISTEN_PORT:'0', ALLOWED_EXTENSIONS:'1001,1005',
  GROK_MODE:'mock', DISCLOSURE_GREETING:'false', HANDOFF_TARGET:'1005', HANDOFF_ALLOWED_MODES:'cold',
  ANDROID_GW_ENABLED:'true', ENABLE_REAL_WORLD_DIALLING:'true', MCP_GATEWAY_MODE:'any',
  MCP_ANDROID_ENABLED:'true', MCP_LANDLINE_ENABLED:'true', MAX_CALL_SECONDS:'300',
};
const { config } = await import('../src/config.ts');
const { createMcpClient } = await import('../src/access-store.ts');
const { CallManager } = await import('../src/calls.ts');
const { startMcp } = await import('../src/mcp.ts');

let probes = 0, invalid = false, stall = false, reads = 0;
const renderer = createServer(async (req,res)=>{
  let text = '';
  for await (const chunk of req) text += chunk;
  assert.equal(req.url,'/render');
  assert.equal(text,'Ready.');
  probes++;
  if (stall) return;
  res.setHeader('content-type','audio/x-pcm-s16le-8000');
  res.end(Buffer.alloc(3200,invalid ? 0 : 20));
}).listen(0,'127.0.0.1');
await once(renderer,'listening');
class FakeAri extends EventEmitter {
  connected = true;
  async req(method:string,path:string) {
    assert.equal(method,'GET');
    assert.equal(path,'/endpoints/PJSIP');
    reads++;
    return [{resource:'android-gw',state:'online',channel_ids:[]},
      {resource:'ht813-gw',state:'offline',channel_ids:[]}];
  }
}
const ari = new FakeAri() as unknown as Ari;
const calls = new CallManager(ari);
const server = startMcp(calls,ari);
await once(server,'listening');
const port = (server.address() as {port:number}).port;
async function tool(args:object={},access=token,name='preflight_call') {
  const response = await fetch('http://127.0.0.1:'+port+'/mcp',{
    method:'POST',headers:{authorization:'Bearer '+access,accept:'application/json, text/event-stream',
      'content-type':'application/json',connection:'close'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{
      destination:'1001',objective:'synthetic-private',context_pack:'synthetic-context',...args,
    }}}),
  });
  const {result}:any = await response.json();
  const text = result.content[0].text;
  assert.doesNotMatch(text,/synthetic-|1202555|"1001"|"1005"|127\.0\.0\.1/);
  return result.isError ? null : JSON.parse(text);
}
try {
  const listen = {call_mode:'listen'};
  for (const scope of ['calls:place','system:read'] as const) {
    const client = createMcpClient(config.dataDir,scope,[scope]);
    assert.equal(await tool(listen,client.token),null);
  }
  const missing = await tool(listen);
  assert.deepEqual(missing.kokoro,{state:'not_configured',latency_ms:null});
  assert.equal(missing.candidates[0].say,null);
  const scripted = {...listen,announcement:'Synthetic opening.'};
  assert.equal(await tool(scripted,token,'preview_call'),null);
  const blocked = await tool(scripted);
  assert.equal(blocked.kokoro.state,'not_configured');
  assert.equal(blocked.candidates[0].requires_kokoro,true);
  assert(blocked.candidates[0].reasons.includes('kokoro_unavailable'));
  assert.equal(missing.candidates[0].cold_transfer,true);
  assert.equal(missing.candidates[0].transcription,true);
  assert.equal(missing.candidates[0].outgoing,'not_applicable');
  const limited = createMcpClient(config.dataDir,'preflight',['calls:place','system:read']);
  const restricted = (await tool({},limited.token)).candidates[0];
  assert.equal(restricted.transcription,false);
  assert.equal(restricted.say,null);
  assert.equal(restricted.cold_transfer,false);
  assert.equal((await tool()).candidates[0].say,'xai');
  assert.equal((await tool({...listen,destination:'1005'})).candidates[0].cold_transfer,false);
  const { editProfile } = await import('../src/admin/settings.ts');
  const { database } = await import('../src/store.ts');
  const account = {name:'Separate',adapter:'openai',mode:'live',key:'synthetic-key',minute:0,item:0};
  const providerId = editProfile({action:'saveProfile',collection:'accounts',values:account}).library.accounts[0].id;
  const preset = {name:'Studio',providerId,model:'gpt-realtime-2.1-mini',voice:'cedar',hint:'en',interrupt:true,delay:0};
  const presetId = editProfile({action:'saveProfile',collection:'presets',values:preset}).library.presets[0].id;
  const assistant = {name:'Desk',presetId,agentId:'',recipientId:'',inbound:'en',outbound:'en',languages:[],
    shared:false,enabled:true,disclosure:false,incomingText:'',outgoingText:'',greetings:[],
    standing:'',operator:'',background:'',owner:'',answering:''};
  const profile = editProfile({action:'saveProfile',collection:'profiles',values:assistant}).library.profiles[0];
  const override = (await tool({profile_id:profile.id})).candidates[0];
  assert.equal(override.provider,'openai');
  assert.equal(override.mode,'live');
  assert.equal(override.transcription,false,'OpenAI has no caller text without local ASR');
  assert.equal(override.requires_cohere,false);
  const noAsr = await tool({...listen,profile_id:profile.id});
  assert.equal(noAsr.cohere.state,'not_configured');
  assert.equal(noAsr.candidates[0].provider,'local');
  assert.equal(noAsr.candidates[0].transcription,false);
  assert.equal(noAsr.candidates[0].requires_cohere,true);
  assert(noAsr.candidates[0].reasons.includes('cohere_unavailable'));
  assert.equal(override.say,null);
  database().prepare('UPDATE assistants SET agent_id=? WHERE id=?').run('assigned',profile.id);
  assert.equal(await tool({profile_id:profile.id}),null);

  process.env.KOKORO_PORT = String((renderer.address() as {port:number}).port);
  const before = reads;
  assert.equal(await tool({...listen,handoff_on_human:'cold'}),null);
  assert.equal(await tool({...listen,destination:'9999'}),null);
  assert.equal((await tool(listen,token,'preview_call')).stage,'plan');
  assert.equal(reads,before);
  assert.equal(probes,0);

  config.gateways.lines[0].limits = {maxSeconds:120,defaultSeconds:60,simultaneous:1,ringSeconds:10};
  const dynamic = await tool({...listen,destination:'+12025550123',maximum_duration:500});
  assert.equal(dynamic.stage,'preflight');
  assert.equal(dynamic.line,'unknown');
  assert.equal(dynamic.pbx_connected,true);
  assert.equal(dynamic.capacity_available,true);
  assert.equal(dynamic.kokoro.state,'ready');
  assert(Number.isInteger(dynamic.kokoro.latency_ms));
  assert.equal(probes,1);
  const [mobile,landline] = dynamic.candidates;
  assert.equal(mobile.outgoing,'degraded');
  assert(mobile.reasons.includes('telemetry_missing'));
  assert.equal(mobile.maximum_duration,120);
  assert.equal(mobile.say,'kokoro');
  assert.equal(landline.outgoing,'unavailable');
  assert.equal(landline.maximum_duration,300);

  invalid = true;
  const failed = await tool({call_mode:'playback',announcement:'synthetic-line',after_playback:'cold'});
  assert.equal(failed.kokoro.state,'unavailable');
  assert.equal(failed.candidates[0].transcription,false);
  assert.equal(failed.candidates[0].say,null);
  assert.equal(failed.candidates[0].requires_kokoro,true);
  assert(failed.candidates[0].reasons.includes('kokoro_unavailable'));
  config.handoffAllowedModes = [];
  assert.equal((await tool(listen)).candidates[0].cold_transfer,false);
  stall = true;
  const timeout = await tool(listen);
  assert.equal(timeout.kokoro.state,'unavailable');
  assert.equal(timeout.candidates[0].say,null);
  assert.equal(calls.list().length,0);
} finally {
  renderer.close();
  server.close();
  await calls.shutdown();
}
console.log('PASS preflight access, validation, line health, speech, duration and transfer capabilities');
