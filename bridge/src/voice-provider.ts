import { isVoiceProvider, openaiEndpoint, voiceCatalog, type VoiceProviderId } from './voice-catalog.ts';
import { config } from './config.ts';
import { OpenAISession } from './openai.ts';
import { LocalAsr } from './local-asr.ts';
import { GrokSession } from './grok.ts';

// Adapters expose a shared realtime event stream. The call manager owns
// screening, media and tools. No sessions or conversation state are shared.
export type VoiceSession = Pick<GrokSession,'connect'|'emit'|'send'|'appendAudio'|'open'|'openedAt'|'closed'|'textItems'|'close'|'seconds'> & Pick<import('node:events').EventEmitter,'on'> & {readonly callerTextCurrent?:boolean};
type Account = Pick<typeof config,'mode'|'liveUrl'|'mockUrl'|'model'|'xaiKey'|'openaiKey'|'voiceProvider'>;
interface Provider {
  label:string;
  create:(label:string)=>VoiceSession;
  connect:(session:VoiceSession,account?:Account)=>Promise<void>;
}

const providers:Record<VoiceProviderId,Provider> = {
  openai:{
    label:voiceCatalog.openai.name,
    create:label => new OpenAISession(label),
    connect(session, account = config) {
      const live = account.mode==='live';
      if (account.voiceProvider!=='openai' || (live && !account.openaiKey.trim())) throw new Error('Check OPENAI_API_KEY.');
      const url = live ? openaiEndpoint : account.mockUrl;
      return session.connect(url+'?model='+encodeURIComponent(account.model),live ? account.openaiKey : 'mock-key');
    },
  },
  xai:{
    label:voiceCatalog.xai.name,
    create:label => new GrokSession(label),
    connect(session, account = config) {
      const live = account.mode === 'live';
      if (account.voiceProvider!=='xai' || (live && (!account.xaiKey.trim() || /(^|\.)openai\.com\.?$/.test(new URL(account.liveUrl).hostname))))
        throw new Error('Check the xAI endpoint and XAI_API_KEY.');
      const url = (live ? account.liveUrl : account.mockUrl) + '?model=' + encodeURIComponent(account.model);
      return session.connect(url,live ? account.xaiKey : 'mock-key');
    },
  },
};
export function agentConfigured(account:Account):boolean {
  return account.mode==='mock' || !!(account.voiceProvider==='openai' ? account.openaiKey : account.xaiKey).trim();
}

// Passive live sessions never construct a cloud adapter, even with a saved preset.
const offline:Provider = {
  label:'Local Cohere',
  create:()=>new LocalAsr(),
  connect(session) {
    if (!(session instanceof LocalAsr)) throw Error('Expected local recognition.');
    return session.connect();
  },
};

export function voiceProvider(account:Account = config,passive=false,rolling=false):Provider {
  if (passive && account.mode==='live')
    return rolling ? {...offline, create:()=>new LocalAsr(true)} : offline;
  if (!isVoiceProvider(account.voiceProvider)) throw new Error('Choose an installed voice provider.');
  if (account.voiceProvider==='openai' && account.mode==='live')
    return {...providers.openai, create:label=>new OpenAISession(label,true)};
  return providers[account.voiceProvider];
}
