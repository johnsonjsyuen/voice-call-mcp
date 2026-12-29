import { isVoiceProvider, openaiEndpoint, voiceCatalog, type VoiceProviderId } from './voice-catalog.ts';
import { config } from './config.ts';
import { OpenAISession } from './openai.ts';
import { Cascade } from './cascade.ts';
import { GrokSession } from './grok.ts';

// Adapters expose a shared realtime event stream. The call manager owns
// screening, media and tools. No sessions or conversation state are shared.
export type VoiceSession = Pick<GrokSession,'connect'|'emit'|'send'|'appendAudio'|'open'|'openedAt'|'closed'|'textItems'|'close'|'seconds'> & Pick<import('node:events').EventEmitter,'on'>;
type Account = Pick<typeof config,'mode'|'liveUrl'|'mockUrl'|'model'|'routerKey'|'xaiKey'|'openaiKey'|'voiceProvider'>;
interface Provider {
  label:string;
  create:(label:string)=>VoiceSession;
  connect:(session:VoiceSession,account?:Account)=>Promise<void>;
}

function localProvider(id:'local'|'local-pi'):Provider {
  return {
    label:voiceCatalog[id].name,
    create:()=>new Cascade(id==='local-pi'),
    connect(session,account=config) {
      if (account.voiceProvider!==id || account.mode!=='live' || !(session instanceof Cascade))
        throw Error('Invalid local voice configuration.');
      return session.connect('',id==='local' ? account.routerKey : '');
    },
  };
}

const providers:Record<VoiceProviderId,Provider> = {
  local:localProvider('local'),
  'local-pi':localProvider('local-pi'),
  openai:{
    label:voiceCatalog.openai.name,
    create:label => new OpenAISession(label),
    connect(session, account = config) {
      const live = account.mode==='live';
      if (session instanceof Cascade || account.voiceProvider!=='openai' || (live && !account.openaiKey.trim())) throw new Error('Check OPENAI_API_KEY.');
      const url = live ? openaiEndpoint : account.mockUrl;
      return session.connect(url+'?model='+encodeURIComponent(account.model),live ? account.openaiKey : 'mock-key');
    },
  },
  xai:{
    label:voiceCatalog.xai.name,
    create:label => new GrokSession(label),
    connect(session, account = config) {
      const live = account.mode === 'live';
      if (session instanceof Cascade || account.voiceProvider!=='xai' || (live && (!account.xaiKey.trim() || /(^|\.)(openai\.com|openrouter\.ai)\.?$/.test(new URL(account.liveUrl).hostname))))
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
