// Shared by the host validator, dashboard and realtime adapters. A provider
// can offer its own presets and still accept custom identifiers.
// https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech#available-voices
export const openaiEndpoint = 'wss://api.openai.com/v1/realtime';
export const voiceCatalog = {
  xai: {
    name:'xAI · Grok Voice', model:'grok-voice-latest', voice:'eve',
    voices:'altair ara atlas aurora carina castor celeste cosmo eve helios helix iris kepler leo liora lumen luna lux naksh orion perseus rex rigel sal sirius ursa zagan zenith'.split(' '),
  },
  openai: {
    name:'OpenAI Realtime', model:'gpt-realtime-2.1-mini', voice:'marin',
    voices:'marin cedar alloy ash ballad coral echo sage shimmer verse'.split(' '),
  },
};

export function validateOpenAI(model:string,voice:string) {
  if (!/^gpt-realtime[\w.-]*$/.test(model) || !voiceCatalog.openai.voices.includes(voice))
    throw new Error('Choose a GPT Realtime model and a built-in OpenAI voice.');
}
export type VoiceProviderId = keyof typeof voiceCatalog;
export const voiceProviders = Object.entries(voiceCatalog).map(([id,details])=>({id,...details}));
export const isVoiceProvider = (id:string):id is VoiceProviderId => Object.hasOwn(voiceCatalog,id);
