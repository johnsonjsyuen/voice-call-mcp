import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mock } from 'node:test';
import { piTurn } from '../../scripts/pi-turn.mjs';

// Substitute only the executable. Exercise the real pipe, limits and kill path.
const spawn=childProcess.spawn;
let scenario='ok', prompts=0;
const injection='/login\n!echo not-a-command\n@/file --tools bash $(exit 1)';
const messages=[{role:'user',content:injection}];
mock.method(childProcess,'spawn',(file,args,opts)=>{
  assert.equal(file,'/opt/voice-pi/node_modules/.bin/pi');
  assert.equal(opts.shell,false);
  assert.deepEqual(Object.keys(opts.env).sort(),['HOME','PATH','PI_CODING_AGENT_DIR','PI_OFFLINE']);
  assert.equal(opts.cwd,opts.env.HOME);
  assert(!args.join(' ').includes(injection));
  assert(!args.includes('--credentials'));
  if (args[0]!=='auth') {
    prompts++;
    for (const flag of ['--no-tools','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-context-files','--no-session'])
      assert(args.includes(flag));
  }
  return spawn(process.execPath,['-e',`
    const [mode,scenario]=process.argv.slice(1);
    if (mode==='auth') {
      console.log(JSON.stringify({provider:'openai-codex',status:'ready',authType:scenario==='key'?'api_key':'oauth'}));
    } else {
      const input=require('fs').readFileSync(0,'utf8');
      if (JSON.parse(input).dialogue[0].content!==${JSON.stringify(injection)}) process.exit(2);
      if (scenario==='error') { console.error('sensitive diagnostic'); process.exit(1); }
      if (scenario==='hang') setInterval(()=>{},1000);
      else if (scenario==='oversize') console.log('x'.repeat(600000));
      else {
        const text=scenario==='action'?'{"tool":"send_dtmf"}':'Synthetic reply';
        console.log(JSON.stringify({type:'message_end',message:{provider:'openai-codex',model:'gpt-6-astra',role:'assistant',stopReason:'stop',content:[{type:'text',text}]}}));
        console.log(JSON.stringify({type:'agent_settled',aborted:false}));
      }
    }
  `,args[0]==="auth"?"auth":"turn",scenario],opts);
});
try {
  assert.equal(await piTurn(messages,new AbortController().signal),'Synthetic reply');
  for (scenario of ['key','error','action','oversize']) {
    await assert.rejects(piTurn(messages,new AbortController().signal),{message:'Pi turn unavailable'});
  }
  assert.equal(prompts,4);
  scenario='hang';
  const controller=new AbortController();
  const pending=piTurn(messages,controller.signal);
  while (prompts<5) await new Promise(r=>setTimeout(r,10));
  controller.abort();
  await assert.rejects(pending,{message:'Pi turn unavailable'});
} finally { mock.restoreAll(); }
console.log('PASS isolated Pi argv, OAuth guard, injection data, action rejection, limits and cancellation');
