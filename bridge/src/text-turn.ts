// Only text messages and the tools offered for this call cross the LLM boundary.
import { voiceCatalog } from './voice-catalog.ts';

export type Message = {role:'system'|'assistant'|'user';content:string};
export type Tool = {name:string;description:string;parameters:any};
export type Action = {id:string;name:string;arguments:string};

function invalid():never { throw Error('Invalid text response'); }

// The bridge currently offers objects containing strings, enums and string arrays.
// Fail closed for future schemas until their constraints are implemented here.
function validate(action:Action,tools:Tool[]) {
  const schema=tools.find(t=>t.name===action.name)?.parameters;
  const args=JSON.parse(action.arguments);
  if (!/^[\w.:/-]{1,200}$/.test(action.id) || schema?.type!=='object' || !args ||
      typeof args!=='object' || Array.isArray(args)) invalid();
  for (const key of schema.required ?? []) if (!Object.hasOwn(args,key)) invalid();
  for (const [key,value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties,key)) invalid();
    const field=schema.properties[key];
    if (field.type==='array' && field.items.type==='string') {
      if (!Array.isArray(value) || value.length>12 || value.some(v=>typeof v!=='string' || v.length>512)) invalid();
    } else if (field.type!=='string' || typeof value!=='string' || value.length>1000 ||
      (field.enum && !field.enum.includes(value)) || (!field.enum && !value.trim())) invalid();
  }
  if (action.name==='send_dtmf' && !/^[0-9*#]{1,16}$/.test(args.digits)) invalid();
}

export async function routerTurn(key:string,messages:Message[],tools:Tool[],signal:AbortSignal) {
  const response=await fetch('https://openrouter.ai/api/v1/chat/completions',{
    method:'POST',redirect:'error',signal,
    headers:{authorization:'Bearer '+key,'content-type':'application/json',accept:'text/event-stream'},
    body:JSON.stringify({model:voiceCatalog.local.model,stream:true,max_tokens:512,messages,
      ...(tools.length ? {tools:tools.map(fn=>({type:'function',function:fn})),parallel_tool_calls:false} : {})}),
  });
  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    await response.body?.cancel();
    invalid();
  }
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let bytes=0, pending='', finish='', text='', done=false;
  let action:Action|undefined;
  for await (const chunk of response.body) {
    if ((bytes+=chunk.length)>262144) invalid();
    pending+=decoder.decode(chunk,{stream:true});
    const lines=pending.split('\n');
    pending=lines.pop()!;
    for (const line of lines) {
      if (!line.trim() || line.startsWith(':')) continue;
      if (done || !line.startsWith('data:')) invalid();
      const data=line.slice(5).trim();
      if (data==='[DONE]') { done=true; continue; }
      const event=JSON.parse(data);
      if (event.error || !Array.isArray(event.choices)) invalid();
      if (!event.choices.length && event.usage) continue;
      const [choice]=event.choices;
      if (finish || event.choices.length!==1 || choice.index!==0 || choice.error) invalid();
      const delta=choice.delta ?? {};
      if (delta.audio || delta.refusal || delta.function_call) invalid();
      if (delta.content!=null) {
        if (typeof delta.content!=='string') invalid();
        text+=delta.content;
      }
      if (delta.tool_calls?.length) {
        const [part]=delta.tool_calls;
        if (delta.tool_calls.length!==1 || part.index!==0 || (part.type && part.type!=='function')) invalid();
        if (!action) action={id:part.id,name:part.function?.name,arguments:''};
        else if (part.id || part.function?.name) invalid();
        if (typeof action.id!=='string' || typeof action.name!=='string' || typeof (part.function?.arguments ?? '')!=='string') invalid();
        action.arguments+=part.function?.arguments ?? '';
      }
      if (text.length>1200 || (action?.arguments.length ?? 0)>4096) invalid();
      finish=choice.finish_reason ?? '';
    }
  }
  if (!done || (pending+decoder.decode()).trim()) invalid();
  if (action) {
    if (finish!=='tool_calls' || text.trim()) invalid();
    validate(action,tools);
  } else if (finish!=='stop' || !text.trim()) invalid();
  return {text:text.trim(),action};
}
