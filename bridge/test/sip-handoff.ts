// Run only in scripts/ci-mock-calls.sh's disposable, networkless PBX namespace.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { SipUA, type Rtp } from './sip-ua.ts';
import { goertzel, tone } from '../src/audio.ts';

const env = process.env;
if (env.SIP_HANDOFF_FIXTURE !== 'true' || env.E2E_ISOLATED !== 'true' ||
    env.HOST_LAN_IP !== '127.0.0.2' || env.HANDOFF_TARGET !== '1005' ||
    env.GROK_MODE !== 'mock' || env.XAI_API_KEY || env.OPENAI_API_KEY ||
    !env.SIP_1003_PASSWORD || !env.SIP_1005_PASSWORD || !env.ARI_PASSWORD || !env.MCP_TOKEN)
  throw Error('Requires isolated mock handoff fixture');

async function tool(name:string,args:object={}) {
  const res = await fetch('http://127.0.0.1:8790/mcp',{
    method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
    headers:{authorization:'Bearer '+env.MCP_TOKEN,accept:'application/json, text/event-stream','content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
  });
  const body:any = await res.json();
  assert(body.result && !body.result.isError,'MCP failed: '+name);
  return JSON.parse(body.result.content[0].text);
}
async function channels():Promise<{id:string;name:string}[]> {
  const auth = Buffer.from(env.ARI_USER+':'+env.ARI_PASSWORD).toString('base64');
  const res = await fetch('http://127.0.0.1:8088/ari/channels',{
    redirect:'error',headers:{authorization:'Basic '+auth},signal:AbortSignal.timeout(3000),
  });
  assert(res.ok,'ARI channels unavailable');
  return await res.json() as {id:string;name:string}[];
}
async function until(label:string, check:()=>boolean|Promise<boolean>) {
  const end = Date.now()+12000;
  do {
    if (await check()) return;
    await wait(50);
  } while (Date.now()<end);
  assert.fail('Timeout: '+label);
}

const status = await tool('get_system_status');
assert(status.e2e_isolated===true && status.maintenance_idle===true && status.voice_provider==='openai' &&
  status.voice_mode==='mock' && status.live_key_present===false && status.real_world_dialling===false &&
  status.allowed_extensions.includes('1003') && !status.allowed_extensions.includes('1005') &&
  !status.allowed_extensions.includes('*'),'Unsafe bridge');

const caller = new SipUA({user:'1003',password:env.SIP_1003_PASSWORD});
const owner = new SipUA({user:'1005',password:env.SIP_1005_PASSWORD,server:'127.0.0.2'});
let invites = 0, briefs = 0, classifiers = 0;
owner.on('invite',()=>invites++);
const MENU=400, HUMAN=600, PUBLIC=1200, PRIVATE=1600;
function frames(rtp:Rtp,hz:number) {
  return rtp.rx.filter(f=>goertzel(f.payload,hz)>1500).length;
}

// Only transcribe markers received over the bridge's PCMU input. The mock
// knows nothing about SIP dialogs, timing of transfer or which side is on hold.
const peer = new WebSocketServer({host:'127.0.0.1',port:8091});
peer.on('connection',(ws,req)=>{
  assert(req.headers.authorization==='Bearer mock-key');
  const send = (event:object)=>ws.send(JSON.stringify(event));
  let classifier=false, privateTurn=false, turn=0;
  const samples = new Map<number,number>();
  ws.on('message',raw=>{
    const e = JSON.parse(raw.toString());
    if (e.type==='session.update') {
      assert.equal(e.session.type,'realtime');
      classifier=e.session.tools.some((t:any)=>t.name==='classify_answer');
      if (classifier) classifiers++;
      send({type:'session.updated'});
    } else if (classifier && e.type==='input_audio_buffer.append') {
      const audio=Buffer.from(e.audio,'base64');
      for (const [hz,transcript] of [[MENU,'For English, press one. For Spanish, press two.'],[HUMAN,'Hello?']] as const) {
        const count=samples.get(hz) ?? 0;
        if (count>=1600 || goertzel(audio,hz)<1500) continue;
        if (!count) send({type:'input_audio_buffer.speech_started'});
        samples.set(hz,count+audio.length);
        if (count+audio.length>=1600) {
          send({type:'input_audio_buffer.speech_stopped'});
          send({type:'conversation.item.input_audio_transcription.completed',transcript});
        }
      }
    } else if (e.type==='conversation.item.create' && JSON.stringify(e.item).includes('speaking privately')) {
      privateTurn=true;
    } else if (e.type==='response.create' && !classifier) {
      const item_id='turn-'+(++turn);
      if (privateTurn) briefs++;
      const delta=tone(privateTurn ? PRIVATE : PUBLIC,privateTurn ? 1600 : 600).toString('base64');
      send({type:'response.created'});
      send({type:'response.output_audio.delta',item_id,delta});
      send({type:'response.output_audio.done',item_id});
      send({type:'response.done',response:{status:'completed',output:[]}});
    }
  });
});
await once(peer,'listening');

async function exercise(kind:'warm'|'cold'|'inbound'|'owner-drop') {
  const prior=invites, oldBriefs=briefs, oldClassifiers=classifiers;
  const mode=kind==='cold' ? 'cold' : 'warm';
  let call_id:string;
  if (kind==='inbound') {
    assert.equal(await caller.call('1002'),200);
    await until('inbound greeting',()=>frames(caller.dialog!.rtp,PUBLIC)>=20);
    const list=await tool('list_calls',{limit:5});
    call_id=list.calls.find((c:any)=>c.direction==='inbound' && c.status==='answered').call_id;
    await tool('handoff_call',{call_id,mode,brief:'Synthetic owner note'});
  } else {
    const result=await tool('make_call',{destination:'1003',objective:'Synthetic handoff',confirm:true,
      handoff_on_human:mode,menu_choices:['English']});
    call_id=result.call_id;
    await until('classifier and answered SIP phone',()=>classifiers>oldClassifiers && !!caller.dialog?.established && !caller.dialog.ended);
    const rtp=caller.dialog!.rtp;
    rtp.play(tone(MENU,700));
    await until('menu selection',()=>rtp.dtmfRx.length>0);
    await wait(900);
    assert.equal(invites,prior,'menu triggered premature transfer');
    rtp.play(tone(HUMAN,700));
  }
  const remote=caller.dialog!;
  await until('owner answered',()=>invites>prior && !!owner.dialog?.established && !owner.dialog.ended);
  const handset=owner.dialog!;
  const state=()=>tool('get_call_status',{call_id});
  if (mode==='warm') {
    await until('private briefing on owner RTP',()=>frames(handset.rtp,PRIVATE)>=5);
    assert.equal((await state()).handoff.state,'briefing');
  }
  if (kind==='owner-drop') {
    await owner.hangup();
  } else {
    await until('assistant detached',async()=>{
      if ((await state()).handoff?.state!=='connected' || peer.clients.size) return false;
      const legs=await channels();
      return !legs.some(c=>c.id==='media-'+call_id || c.name.startsWith('WebSocket/')) &&
        ['1003','1005'].every(n=>legs.filter(c=>c.name.startsWith('PJSIP/'+n+'-')).length===1);
    });
    // Different frequencies from all pre-transfer audio, in both directions.
    remote.rtp.play(tone(900,800));
    handset.rtp.play(tone(1100,800));
    await until('two-way speech after detach',()=>frames(handset.rtp,900)>=20 && frames(remote.rtp,1100)>=20);
    await (kind==='cold' ? caller : owner).hangup();
  }
  await until('both phones released and zero ARI channels',async()=>remote.ended && handset.ended &&
    peer.clients.size===0 && (await tool('get_system_status')).maintenance_idle===true);
  const final=await state();
  assert.equal(final.handoff.mode,mode);
  assert.equal(invites-prior,1);
  assert.equal(briefs-oldBriefs,mode==='warm' ? 1 : 0);
  assert.equal(frames(remote.rtp,PRIVATE),0,'private briefing leaked to remote');
  if (mode==='cold') assert.equal(frames(handset.rtp,PRIVATE),0);
  if (kind!=='inbound') assert.deepEqual(remote.rtp.dtmfRx.map(d=>d.digit),['1']);
  const {entries}=await tool('get_call_transcript',{call_id});
  assert.equal(entries.filter((t:any)=>t.role==='event' && t.text.includes('left the call')).length,kind==='owner-drop' ? 0 : 1);
  if (kind==='owner-drop') {
    assert.equal(final.end_reason,'handoff_interrupted');
    assert.equal(final.handoff.state,'failed');
    assert(!final.handoff.connectedAt);
  } else {
    assert.equal(final.handoff.state,'connected');
    if (mode==='warm') assert(frames(handset.rtp,PRIVATE)>=55,'briefing cut short');
  }
  console.log('PASS isolated SIP handoff',kind);
}

try {
  for (const ua of [caller,owner]) {
    await ua.start();
    assert.equal(await ua.register(),200);
  }
  for (const kind of ['warm','cold','inbound','owner-drop'] as const) await exercise(kind);
} finally {
  for (const ua of [caller,owner]) {
    if (ua.registeredFor) await ua.register(0).catch(()=>{});
    ua.close();
  }
  for (const ws of peer.clients) ws.terminate();
  peer.close();
}
