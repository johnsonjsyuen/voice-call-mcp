import type { AndroidGateway } from './android-gateway.ts';
import type { Ari } from './ari.ts';
import type { CallManager } from './calls.ts';
import { config, transfersEnabled } from './config.ts';
import { getLineHealth } from './line-health.ts';
import { probeAsr } from './local-asr.ts';
import { agentConfigured } from './voice-provider.ts';
import { resolveSpeech } from './profiles.ts';
import { renderLine, rendererPort } from './scripted.ts';

async function probeKokoro(signal:AbortSignal) {
  if (!rendererPort()) return {state:'not_configured',latency_ms:null};
  const started = performance.now();
  try {
    // Exercise the same response validation as say. No caller input goes to the probe.
    await renderLine('Ready.',AbortSignal.any([signal,AbortSignal.timeout(3000)]));
    return {state:'ready',latency_ms:Math.round(performance.now()-started)};
  } catch {
    return {state:'unavailable',latency_ms:Math.round(performance.now()-started)};
  }
}

type Request = Parameters<CallManager['previewCall']>[0];

// Only check credential presence after the offline plan has authorised every profile.
// Never start a provider session or include account details or errors in the response.
function configured(gateway:string|undefined, profileId:string|undefined) {
  try {
    const voice = resolveSpeech(gateway,profileId) ?? config;
    return agentConfigured(voice);
  } catch { return false; }
}

export async function preflightCall(calls:CallManager, ari:Ari, android:AndroidGateway|undefined,
  input:Request, access:{control:boolean; transcript:boolean}, signal:AbortSignal) {
  const plan = calls.outboundPlan(input, 'preflight');
  const playback = plan.call_mode==='playback';
  const conversation = plan.call_mode==='conversation';
  const cold = access.control && transfersEnabled() && config.handoffAllowedModes.includes('cold')
    && !input.calleeIsOwner && input.destination.trim()!==config.handoffTarget
    && (!playback || plan.after_playback==='cold');
  const candidates = plan.candidates.map(({selected,gateway,maxDurationSec,requiresKokoro,requiresAsr})=>{
    const {line,provider,mode} = selected;
    const voice = !playback && (!conversation || configured(gateway,input.profileId));
    const local = !conversation || provider==='openai';
    const localTranscript = requiresAsr || (conversation && mode==='live' && provider==='openai');
    return {gateway,line,provider,mode,voice,local,requiresKokoro,requiresAsr,localTranscript,maxDurationSec};
  });
  const [health,kokoro,cohere] = await Promise.all([
    getLineHealth(ari,calls,android),probeKokoro(signal),
    candidates.some(c=>c.localTranscript) ? probeAsr(signal) : undefined,
  ]);
  signal.throwIfAborted();
  return {
    stage:'preflight',call_mode:plan.call_mode,route:plan.route,line:plan.line,
    pbx_connected:health.pbx_connected,capacity_available:calls.activeCount()<config.maxConcurrent,kokoro,cohere,
    candidates:candidates.map(({gateway,line,provider,mode,voice,local,requiresKokoro,requiresAsr,localTranscript,maxDurationSec})=>{
      const status = health.lines.find(item=>item.id===gateway);
      const reasons = status?.reasons.filter(reason=>reason!=='incoming_disabled') ?? [];
      if (!playback && !voice) reasons.push('voice_unavailable');
      if (requiresAsr && cohere?.state!=='ready') reasons.push('cohere_unavailable');
      if (requiresKokoro && kokoro.state!=='ready') reasons.push('kokoro_unavailable');
      return {
        line,provider,mode,maximum_duration:maxDurationSec,reasons,
        outgoing:gateway ? status?.outgoing ?? 'unknown' : 'not_applicable',
        transcription:voice && access.transcript && (!localTranscript || cohere?.state==='ready'),
        say:!voice || !access.control ? null : !local ? 'xai' : kokoro.state==='ready' ? 'kokoro' : null,
        cold_transfer:cold,requires_kokoro:requiresKokoro,requires_cohere:requiresAsr,
      };
    }),
  };
}
