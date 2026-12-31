// Persist only bounded categories and catalog values. Names, endpoint URLs,
// credentials, arbitrary model/voice identifiers and prompt text stay out.
import { z } from 'zod';
import { voiceCatalog } from './voice-catalog.ts';
import type { PhoneMatch } from './phone-book.ts';

const categories = z.enum(['base_prompt','party_number','objective','standing_instructions','instructions',
  'owner_profile','conversation_context','approved_contact','context_pack','phone_book','live_updates','greeting_choices']);
const setup = z.object({
  line:z.string().regex(/^(internal|android|landline|g-[a-f0-9]{14}|custom|unknown)$/),
  provider:z.enum(['xai','openai','local']), mode:z.enum(['live','mock']),
  model:z.enum([voiceCatalog.xai.model,voiceCatalog.openai.model,'cohere','none','custom']),
  voice:z.enum([...voiceCatalog.xai.voices,...voiceCatalog.openai.voices,'local','custom']),
  scriptedDisclosure:z.boolean(), context:z.array(categories),
});
const receipt = z.object({ selected:setup, sessionSubmitted:setup.optional(), sessionUpdateObserved:z.boolean().optional() });
export type SetupReceipt = z.infer<typeof receipt>;
export function safeReceipt(value:unknown) {
  return receipt.safeParse(value).data;
}

type Inputs = {
  callMode?: import('./call-types.ts').CallMode;
  objective:string; instructions?:string; conversationContext?:string; contextPack?:string;
  contact?:string; calleeIsOwner?:boolean; liveUpdates?:unknown[];
};
type Voice = {voiceProvider:string; mode:'live'|'mock'; model:string; voice:string; disclosureGreeting:boolean};
export function describeSetup(line:string|undefined, voice:Voice, input:Inputs,
  defaults:{profile:string;instructions:string}, match?:PhoneMatch, greetings=false) {
  const lineId = line === undefined ? 'internal' : setup.shape.line.safeParse(line).data ?? 'custom';
  if (input.callMode==='playback' || (voice.mode==='live' && input.callMode==='listen')) {
    return setup.parse({line:lineId,provider:'local',mode:voice.mode,model:input.callMode==='listen'?'cohere':'none',
      voice:'local',scriptedDisclosure:voice.disclosureGreeting,context:[]});
  }
  if (voice.voiceProvider!=='xai' && voice.voiceProvider!=='openai') throw Error('Unknown voice provider.');
  const catalog = voiceCatalog[voice.voiceProvider];
  const context:z.infer<typeof categories>[] = ['base_prompt','party_number'];
  if (input.objective) context.push('objective');
  if (defaults.instructions) context.push('standing_instructions');
  if (input.instructions) context.push('instructions');
  if (input.calleeIsOwner && defaults.profile) context.push('owner_profile');
  if (input.conversationContext) context.push('conversation_context');
  if (input.contact) context.push('approved_contact');
  if (input.contextPack) context.push('context_pack');
  if (match && !match.imported) context.push('phone_book');
  if (input.liveUpdates?.length) context.push('live_updates');
  if (greetings) context.push('greeting_choices');
  return setup.parse({
    line:lineId,
    provider:voice.voiceProvider, mode:voice.mode,
    model:voice.model===catalog.model ? catalog.model : 'custom',
    voice:catalog.voices.includes(voice.voice) ? voice.voice : 'custom',
    scriptedDisclosure:voice.disclosureGreeting,
    context:input.callMode === 'listen' ? [] : context,
  });
}
