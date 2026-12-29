import { isVoiceProvider, openaiEndpoint, voiceCatalog, type VoiceProviderId } from './voice-catalog.ts';
import { config } from './config.ts';
import { OpenAISession } from './openai.ts';
import { GrokSession } from './grok.ts';

// Adapters expose a shared realtime event stream. The call manager owns
// screening, media and tools. No sessions or conversation state are shared.
export type VoiceSession = Pick<GrokSession,'connect'|'emit'|'on'|'send'|'appendAudio'|'open'|'openedAt'|'closed'|'textItems'|'close'|'seconds'>;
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
export function voiceProvider(account:Account = config):Provider {
  if (!isVoiceProvider(account.voiceProvider)) throw new Error('Choose an installed voice provider.');
  return providers[account.voiceProvider];
}
