import type { AndroidGateway } from './android-gateway.ts';
import { getLineHealth } from './line-health.ts';
import { preflightCall } from './preflight.ts';
// Phase 3: authenticated Streamable HTTP MCP server so Grok Bot can drive calls.
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { config, log, maxTimerSeconds, outboundHandoffDefault, realWorldEnabled, transfersEnabled } from './config.ts';
import type { CallManager } from './calls.ts';
import { safeReceipt, type SetupReceipt } from './call-setup.ts';
import { callbackSchema, listCallbacks } from './callbacks.ts';
import { MENU_LABEL } from './answer-detector.ts';
import { readOperatorRules } from './operator.ts';
import { maintenanceLocked } from './maintenance.ts';
import type { Ari } from './ari.ts';
import { activeMcpClient, authenticateMcpClient, bootstrapMcpClient, onMcpRevocation, readAgentLimits, type McpScope } from './access-store.ts';

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: `Error: ${(e as Error).message ?? String(e)}` }] });
// Call scopes do not grant access to directory membership. Filter every
// candidate and receipt stage without mutating the owner's history.
function mcpSetup(setup:SetupReceipt['selected']) {
  return {...setup, context:setup.context.filter(category=>category!=='phone_book')};
}

function mcpReceipt(value:unknown) {
  const receipt = safeReceipt(value);
  if (!receipt) return;
  return {selected:mcpSetup(receipt.selected), sessionUpdateObserved:receipt.sessionUpdateObserved,
    sessionSubmitted:receipt.sessionSubmitted && mcpSetup(receipt.sessionSubmitted)};
}

function buildServer(calls: CallManager, ari: Ari, disconnected: AbortSignal, allowed: (scope: McpScope) => boolean, active: () => boolean, clientId: string, agentId?: string, android?:AndroidGateway): McpServer {
  const limits = readAgentLimits(config.dataDir,agentId);
  const eventWait = Math.min(config.waitMaxSec, limits.waitSeconds ?? config.waitMaxSec);
  const defaultWait = Math.min(config.waitDefaultSec,eventWait);
  const maxContext = Math.min(config.maxPackChars,limits.contextChars ?? config.maxPackChars);
  const wrap = <A>(fn: (a: A, signal?: AbortSignal) => Promise<unknown> | unknown) => async (a: A, extra?: { signal: AbortSignal }) => {
    try {
      if (!active()) throw new Error('Client access was revoked.');
      const value = await fn(a, extra?.signal);
      if (!active()) throw new Error('Client access was revoked.');
      return ok(value);
    } catch (error) { return fail(error); }
  };

  const readOperator = allowed('operator:read');
  const readTranscript = allowed('calls:transcript');
  const readEvents = async (args: Parameters<CallManager['waitForEvents']>[0]) => {
    const result = await calls.waitForEvents(args);
    return {
      ...result,
      pending_questions: readOperator ? result.pending_questions : [],
      events: result.events.filter(event => readOperator || event.type !== 'question').map(event => {
        if (readTranscript) return event;
        const { message, summary, ...publicEvent } = event;
        return publicEvent;
      }),
    };
  };
  const s = new McpServer({ name: 'mcp-voice-calls', version: '0.2.0-beta.2' });
  const handoffDescriptions = {
    warm: `"warm" briefs ${config.ownerName} privately, connects them and leaves.`,
    cold: '"cold" connects them as soon as they answer, with no brief.',
    monitored: '"monitored" gives a private brief and then uses local transcription when available.',
  };
  const allowedHandoffs = config.handoffAllowedModes.map(mode => handoffDescriptions[mode]).join(' ');
  const humanHandoffs = config.handoffAllowedModes.filter(mode => mode !== 'monitored');

  const outboundSchema = {
      call_mode: z.enum(['conversation','playback','listen']).optional().describe('Default conversation. Playback plays one approved clip without a voice session. Live listen uses local Cohere without replies and permits explicit local say and cold transfer.'),
      recording_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional().describe('Approved local recording ID for playback or listen. Omit the .ulaw extension.'),
      announcement: z.string().trim().min(1).max(1000).optional().describe('Literal approved text rendered by local Kokoro instead of recording_id. Playback requires one of these two sources.'),
      after_playback: z.enum(['hangup','cold']).optional().describe('Playback only. Hang up by default or transfer directly to the owner with approval.'),
      destination: z.string().describe('Local extension ("1001") or, real-world numbers in full E.164 with a leading +, e.g. "+14155550123"'),
      objective: z.string().describe('What the call should achieve'),
      language: z.string().optional().describe('Preferred spoken language for this call, e.g. fr or pt-BR. Subject to the configured language policy.'),
      profile_id: z.string().optional().describe('Use an authorised speaking profile. Omit to use the selected line or shared profile.'),
      greeting_id: z.string().optional().describe('Use this saved outbound greeting in the selected language.'),
      instructions: z.string().optional().describe('How the voice agent should behave / what it may say'),
      conversation_context: z.string().optional().describe('Background facts the voice agent may use'),
      callee_is_owner: z.boolean().optional().describe('true ONLY when the person being called is the owner themselves. Default false: the voice agent then shares no personal information about the owner beyond what the objective explicitly requires.'),
      contact: z.string().optional().describe('APPROVED contact details the voice agent may give when explicitly asked, e.g. "Phone: +1...; Email: ...; Surname: ...". She gives one item at a time, only on request, with no ask_operator round trip. Needed for bookings. Include only what you are happy to share with this callee.'),
      context_pack: z.string().optional().describe('PRIVATE reference for THIS call, loaded into the voice session from the start. Include ONLY what the objective needs (minimum necessary: e.g. just the one fact or time slot, not a full calendar or message). The agent is told never to recite it, but anything you put here can leak, so keep it minimal. Up to ~200k chars.'),
      callback: callbackSchema.optional().describe('Only with explicit authorisation, allow this exact number to call back about the task. Supply minimum permitted context and a distinctive phrase to check before resuming.'),
      maximum_duration: z.number().int().min(0).max(maxTimerSeconds).optional()
        .describe(`Seconds; omit to use the gateway default or ${config.defaultCallSeconds} seconds. Use 0 to request no per-call limit. Installation and gateway limits still apply.`),
      outbound_voicemail: z.object({
        name: z.string().trim().min(1).max(64),
        reason: z.string().trim().min(1).max(180),
        callback_number: z.string().optional(),
      }).optional().describe('Requires xAI or local Kokoro for OpenAI. Opt in to leaving an approved name and brief reason after a confirmed recording cue. Enable a callback task. Omit callback_number to use the selected line’s number.'),
      handoff: z.enum(['off', ...config.handoffAllowedModes]).optional().describe(transfersEnabled()
        ? `How the voice agent may put the call through to ${config.ownerName} (extension ${config.handoffTarget}). Default "${outboundHandoffDefault()}". "off" disables handoff for the voice agent. ${allowedHandoffs} If the owner doesn't answer, the agent takes a message.`
        : 'Transfers are disabled. Omit this argument or use "off".'),
      handoff_on_human: (humanHandoffs.length ? z.enum(humanHandoffs) : z.never()).optional()
        .describe('Conversation only. Ring the owner once only after a likely person answers. Use warm for a private brief or cold to connect directly.'),
      menu_choices: z.array(z.string().trim().regex(MENU_LABEL)).min(1).max(3).optional()
        .describe('With handoff_on_human, navigate announced department or language labels in order, e.g. ["English", "reservations"]. Never use for payments, confirmations or account credentials.'),
  };
  const outboundRequest = (a:any) => {
    const voicemail = a.outbound_voicemail;
    if (a.after_playback === 'cold' && !allowed('calls:control')) throw new Error('Cold transfer requires calls:control.');
    return { callMode:a.call_mode, recordingId:a.recording_id, announcement:a.announcement, afterPlayback:a.after_playback,
      destination: a.destination, objective: a.objective, language: a.language, greetingId: a.greeting_id, instructions: a.instructions, conversationContext: a.conversation_context, contextPack: a.context_pack, contact: a.contact, calleeIsOwner: a.callee_is_owner, handoff: a.handoff, maxDurationSec: a.maximum_duration, callback: a.callback, confirm: a.confirm,
      outboundVoicemail: voicemail && { name: voicemail.name, reason: voicemail.reason, callbackNumber: voicemail.callback_number },
      handoffOnHuman: a.handoff_on_human, menuChoices: a.menu_choices,
      profileId: a.profile_id, agentId,
    };
  };
  if (allowed('calls:place') && allowed('system:read')) s.registerTool('preflight_call', {
    title:'Check outbound call readiness',
    description:'Check a preview_call plan against gateway availability, duration limits, transcription, exact speech and cold transfer. Checks local Cohere readiness when applicable and probes Kokoro with a fixed test phrase. No dial, reservation or external provider check. Check every candidate and obtain separate approval before make_call.',
    inputSchema:outboundSchema,
  }, wrap((a:any,signal)=>preflightCall(calls,ari,android,outboundRequest(a),
    {control:allowed('calls:control'),transcript:readTranscript},signal ? AbortSignal.any([signal,disconnected]) : disconnected)));

  if (allowed('calls:place')) s.registerTool('preview_call', {
    title:'Preview outbound call setup',
    description:'Offline plan only. Use preflight_call for readiness when permitted. Dynamic routes show eligible candidates. No call, reservation, approval or readiness check. Always get separate approval before make_call.',
    annotations:{readOnlyHint:true},
    inputSchema:outboundSchema,
  }, wrap((a:any)=>{
    const plan = calls.previewCall(outboundRequest(a));
    return {...plan,candidates:plan.candidates.map(mcpSetup)};
  }));

  if (allowed('calls:place')) s.registerTool('make_call', {
    title: 'Place an outbound call',
    description: `Check business hours in the destination timezone and use preflight_call when available. Choose conversation for dialogue, conversation with handoff_on_human and optional menu_choices for simple keypad menus (manual say/DTMF blocked during detection), listen for supervised IVR (get_call_transcript with timeout_s, send_dtmf, local Kokoro say, then wait_for_human for approved cold transfer), playback for one announcement. Allowed local extensions: ${config.allowedExtensions.join(', ')}. Real-world numbers are ${realWorldEnabled() ? `ENABLED subject to gateway country rules: pass the number in full E.164 with a leading + (e.g. +14155550123), still only with confirm=true; malformed and premium-rate numbers are refused` : 'disabled'}. Obtain explicit approval for each attempt including retries before confirm=true. If the response is lost, check list_calls first. Returns a call_id. In conversation mode loop wait_for_question(call_id, since_seq) to receive the agent's questions within ~100 ms and answer_question immediately.`,
    inputSchema: {
      ...outboundSchema,
      confirm: z.boolean().describe('Must be true, and only after the user approved this call'),
    },
  }, wrap(async (a: any) => {
    const r = await calls.makeCall(outboundRequest(a));
    return { call_id: r.id, call_mode:r.callMode, after_playback:r.afterPlayback, callback_task_id: r.callbackTaskId, status: r.status, gateway: r.gateway, gateway_reason: r.gatewayReason, carrier_rate: r.carrierRate && { currency: r.carrierRate.currency, prefix: r.carrierRate.prefix, per_minute: r.carrierRate.perMinute }, mode: r.mode, language: r.language, handoff_mode: r.handoffMode, handoff_on_human: r.humanHandoffMode, note: r.callMode !== 'playback' && r.mode === 'mock' ? 'GROK_MODE=mock: using local mock audio.' : undefined };
  }));

  if (allowed('callbacks:read')) s.registerTool('list_callbacks', {
    title: 'List return-call tasks',
    description: 'Task IDs, numbers, states and return-call deadlines. Times are Unix milliseconds. Excludes private task details.',
    inputSchema: {},
  }, wrap(() => ({ callbacks: listCallbacks() })));

  if (allowed('callbacks:write')) s.registerTool('close_callback', {
    title: 'Close a return-call task',
    description: 'With owner approval, mark a task completed or cancelled. This stops any active AI call using the task.',
    inputSchema: { task_id: z.string(), status: z.enum(['completed', 'cancelled']) },
  }, wrap((a: any) => {
    calls.closeCallback(a.task_id, a.status);
    return { task_id: a.task_id, status: a.status };
  }));

  if (allowed('calls:read')) s.registerTool('get_call_status', {
    title: 'Get call status',
    description: 'Status of a call: queued, ringing, answered, completed, failed, busy, no_answer or rejected (screened gateway call), plus timing, end_reason, screened_count and pending operator questions.',
    inputSchema: { call_id: z.string() },
  }, wrap((a: any) => {
    const r = calls.get(a.call_id);
    if (!r) throw new Error(`Unknown call ${a.call_id}`);
    return { waiting_for_human: calls.waitingForHuman(r.id) || undefined, setup_receipt:r.endedAt ? mcpReceipt(r.setupReceipt) : undefined, call_id: r.id, call_mode:r.callMode, after_playback:r.afterPlayback, status: r.status, gateway: r.gateway, gateway_reason: r.gatewayReason, direction: r.direction, remote_party: r.remoteParty, created_at: r.createdAt, ringing_at: r.ringingAt, answered_at: r.answeredAt, ended_at: r.endedAt, end_reason: r.endReason, screened_count: r.screenedCount, handoff_mode: r.handoffMode, handoff_on_human: r.humanHandoffMode, handoff: readTranscript ? r.handoff : r.handoff && { mode: r.handoff.mode, state: r.handoff.state },
      outbound_voicemail: readTranscript ? r.outboundVoicemail : undefined,
      pending_questions: readOperator ? calls.pendingQuestions(r.id).map((q) => ({ question_id: q.id, question: q.question, urgency: q.urgency })) : [] };
  }));

  if (allowed('calls:transcript')) s.registerTool('get_call_transcript', {
    title: 'Get call transcript',
    description: 'Read a snapshot or wait for matching entries on one call. For spoken menu prompts use roles=["caller"] and timeout_s. Pass next_index as since_index even on timeout (it counts all roles). For provisional listen-mode text, start with since_partial_seq=0 and pass next_partial_seq on each poll. Replace the prior partial with the returned partial snapshot, or discard it when null. Partial wording may change. Stop on terminal status. General call events do not carry transcript entries.',
    inputSchema: {
      call_id: z.string(),
      since_index: z.number().int().optional().describe('Only entries from this index on. Defaults to 0.'),
      since_partial_seq: z.number().int().nonnegative().optional().describe('Opt in to listen-mode partial updates. Start at 0, then use next_partial_seq.'),
      roles: z.array(z.enum(['assistant','caller','operator','system','dtmf_in','dtmf_out','event'])).min(1).optional(),
      timeout_s: z.number().nonnegative().optional().describe(`Seconds to wait for a match or call end. Default 0 (snapshot), max ${eventWait}. On expiry timed_out=true.`),
    },
  }, wrap((a: any, signal) => calls.readTranscript(a.call_id, {
    sinceIndex: a.since_index, sincePartialSeq: a.since_partial_seq, roles: a.roles, timeoutMs: a.timeout_s ? toMs(a.timeout_s) : 0,
    signal: signal ? AbortSignal.any([disconnected, signal]) : disconnected,
  })));

  if (allowed('calls:control')) s.registerTool('update_call_context', {
    title: 'Steer an active call',
    description: 'Conversation only. This cannot guarantee silence. Start in listen mode for exact menu control. Give the voice agent new instructions or facts mid-call. Send only what it needs for this call (minimal), nothing more. mode "session" rewrites its system prompt (session.update), "inject" adds a tagged [OPERATOR MESSAGE] to the conversation, "both" (default) does both. respond_now (default true) makes the agent speak it right away, after finishing its current sentence.',
    inputSchema: {
      call_id: z.string(),
      instructions: z.string().optional(),
      additional_context: z.string().optional(),
      language: z.string().optional().describe('Switch this call to a permitted language, e.g. es.'),
      greeting_id: z.string().optional().describe('Choose a saved greeting before the voice session starts.'),
      mode: z.enum(['session', 'inject', 'both']).optional(),
      respond_now: z.boolean().optional(),
    },
  }, wrap((a: any) => {
    const additional = (a.instructions?.length ?? 0) + (a.additional_context?.length ?? 0);
    if (additional && limits.contextChars !== undefined) {
      const record = calls.get(a.call_id);
      const existing = (record?.contextPack?.length ?? 0) + (record?.conversationContext?.length ?? 0) +
        (record?.liveUpdates.reduce((length,text)=>length + text.length,0) ?? 0);
      if (existing + additional > maxContext) throw new Error(`Context too large (max ${maxContext} characters per call).`);
    }
    const r = calls.updateContext(a.call_id, { instructions: a.instructions, additionalContext: a.additional_context, language: a.language, greetingId: a.greeting_id, mode: a.mode, respondNow: a.respond_now });
    return { call_id: r.id, status: r.status, live_updates: r.liveUpdates.length };
  }));

  if (transfersEnabled() && config.handoffAllowedModes.includes('cold') && allowed('calls:control') && readTranscript) {
    s.registerTool('wait_for_human', {
      title: 'Transfer once a person answers after manual menu navigation',
      description: 'Answered listen calls only. Arm once in the queue with on_human=cold_handoff and confirm=true only after the owner requests this transfer. Returns immediately. New English greetings can trigger one cold transfer. Detection is approximate. Keep checking caller transcripts. With calls:read monitor wait_for_call_event with since_seq=next_seq. Use on_human=cancel before resuming manual controls. To stop the call, hang_up.',
      inputSchema: {
        call_id: z.string(), on_human: z.enum(['cold_handoff', 'cancel']),
        confirm: z.boolean().optional().describe('Required true for cold_handoff after explicit approval. Omit for cancel.'),
      },
    }, wrap((a: { call_id: string; on_human: 'cold_handoff' | 'cancel'; confirm?: boolean }) =>
      calls.waitForHuman(a.call_id, a.on_human, a.confirm === true, {
        agentId, active, onRevoke: stop => onMcpRevocation(config.dataDir, clientId, stop),
      })));
  }

  if (transfersEnabled()) {
    if (allowed('calls:control')) s.registerTool('handoff_call', {
      title: `Put an active call through to ${config.ownerName}`,
      description: `Put an answered call through to ${config.ownerName}'s phone now, only when they ask for it. Listen permits only cold transfer without speech. In conversation the agent asks the other party to hold. ${allowedHandoffs} Omit mode to use the call's mode if allowed. Follow progress on wait_for_call_event. In conversation, if unanswered, the agent takes a message and sends a handoff_unanswered webhook.`,
      inputSchema: {
        call_id: z.string(),
        mode: z.enum(config.handoffAllowedModes).optional(),
        brief: z.string().optional().describe(`One or two sentences for the voice agent to brief ${config.ownerName}`),
      },
    }, wrap(async (a: any) => { const h = await calls.handoff(a.call_id, { mode: a.mode, brief: a.brief }); return { call_id: a.call_id, handoff: h }; }));
  }

  if (allowed('calls:control') && config.liveListen && config.handoffTarget) s.registerTool('listen_call', {
    title: 'Invite the owner to listen on mute',
    description: 'Ring the configured private phone once for an answered call, only after the owner explicitly asks to listen to that call. The owner starts muted and the voice conversation continues.',
    inputSchema: { call_id: z.string(), confirm: z.boolean().describe('Must be true after the owner asks to listen to this specific call.') },
  }, wrap(async (a: any) => ({ call_id: a.call_id, status: await calls.listen(a.call_id, a.confirm, agentId) })));

  if (allowed('calls:control')) s.registerTool('send_dtmf', {
    title: 'Press keypad keys on the call',
    description: 'Send 0-9, * or # for the current prompt on an answered call. Never send PINs or one-time codes. Report requested progress immediately, masking private digits. Sent does not mean accepted. Check the next prompt before repeating or trying another route.',
    inputSchema: { call_id: z.string(), digits: z.string() },
  }, wrap(async (a: any) => { await calls.sendDtmf(a.call_id, a.digits, 'operator'); return { call_id: a.call_id, sent: a.digits }; }));

  if (allowed('calls:control')) s.registerTool('say', {
    title: 'Make the voice agent say exact words',
    description: `Speak only approved words. Never give a blanket yes to an ambiguous confirmation. Unavailable in playback. In listen mode say requires local Kokoro and protects the line from interruption. Conversation requires xAI or local Kokoro for OpenAI. Make the voice agent speak exactly the given text on an answered call, word for word (text-to-speech of the literal string, no model rewrite). Use when wording matters (a number, a name, a confirmation, a correction); for steering her behaviour use update_call_context instead. By default she finishes what she is saying first; interrupt=true cuts her off at once. The line is recorded in the transcript as an operator entry. Not available while a handoff to ${config.ownerName} is in progress.`,
    inputSchema: {
      call_id: z.string(),
      text: z.string().describe('Exact words to speak, max 1000 characters'),
      interrupt: z.boolean().optional().describe('Cut off whatever she is saying right now and speak this instead. Default false: wait until she has finished.'),
      interruptible: z.boolean().optional().describe('Whether the other party may talk over this line. Default true; false drops their audio until the line has finished.'),
    },
  }, wrap(async (a: any) => { const r = await calls.say(a.call_id, a.text, { interrupt: a.interrupt, interruptible: a.interruptible }); return { call_id: a.call_id, said: a.text.trim(), interrupted: r.interrupted }; }));

  if (allowed('calls:control')) s.registerTool('hang_up', {
    title: 'Hang up a call',
    description: 'Terminate an active or ringing call and cancel pending detection. On a stop request do this immediately, verify termination and do not redial.',
    inputSchema: { call_id: z.string() },
  }, wrap(async (a: any) => { const r = await calls.hangUp(a.call_id); return { call_id: r.id, status: 'hanging_up' }; }));

  if (allowed('calls:transcript')) s.registerTool('get_call_result', {
    title: 'Get call result',
    description: 'Outcome, summary, transcript, caller details for voicemail, duration, separate AI and carrier cost estimates and follow-up actions.',
    inputSchema: { call_id: z.string() },
  }, wrap((a: any) => calls.result(a.call_id)));

  if (allowed('operator:read')) s.registerTool('get_pending_questions', {
    title: 'Questions from the voice agent',
    description: 'Snapshot (no waiting; prefer wait_for_question). Questions the voice agent asked the operator (via its ask_operator function) that still need an answer. Answer them with answer_question.',
    inputSchema: { call_id: z.string().optional() },
  }, wrap((a: any) => { const rules = readOperatorRules(); return { questions: calls.pendingQuestions(a.call_id).map((q) => calls.serveQuestion(q, rules)) }; }));

  if (allowed('operator:reply')) s.registerTool('answer_question', {
    title: 'Answer the voice agent',
    description: 'Answer a pending ask_operator question. The answer text is spoken to the other person as given, with nothing added, so answer ONLY what was asked, as minimally as possible (e.g. just the balance figure, not the whole SMS or message; just the time slot, not the calendar). No extra personal details.',
    inputSchema: { question_id: z.string(), answer: z.string() },
  }, wrap((a: any) => { const q = calls.answerQuestion(a.question_id, a.answer); return { question_id: q.id, call_id: q.callId, status: q.status }; }));

  const waitArgs = {
    call_id: z.string().optional().describe('Limit to one call; omit to watch all calls'),
    since_seq: z.number().int().optional().describe('next_seq from the previous response; passing it makes the loop gap-free'),
    timeout_s: z.number().optional().describe(`Seconds to wait, default ${defaultWait}, max ${eventWait}. Keep it under your MCP client timeout.`),
  };
  const toMs = (t?: number) => Math.round(Math.min(Math.max(t ?? defaultWait, 0.1), eventWait) * 1000);

  if (allowed('operator:read')) s.registerTool('wait_for_question', {
    title: 'Long-poll for a question from the voice agent',
    description: 'Blocks until the voice agent queues an ask_operator question (returned within ~100 ms of being asked), or the call is answered / ends, or timeout_s passes (then timed_out=true). Returns immediately if a question is already pending. Loop: call again with since_seq=next_seq. Answer each question at once with answer_question.',
    inputSchema: { ...waitArgs, ignore_question_ids: z.array(z.string()).optional().describe('Pending questions you already handled or decided to skip') },
  }, wrap((a: any, signal) => readEvents({ signal: signal ? AbortSignal.any([disconnected, signal]) : disconnected, callId: a.call_id, sinceSeq: a.since_seq, timeoutMs: toMs(a.timeout_s), wake: 'question', ignoreQuestionIds: a.ignore_question_ids })));

  if (allowed('calls:read')) s.registerTool('wait_for_call_event', {
    title: 'Long-poll for any call event',
    description: 'Use get_call_transcript with timeout_s for speech and tones. This waits for status changes (ringing, answered), questions, handoff progress (type "handoff": ringing, briefing, connected, failed, cancelled, unanswered_message with the message taken), and the call ending (status completed/failed/busy/no_answer, with end_reason). Use it to wait for the call to end. wait_for_question also wakes on handoff failed / unanswered_message.',
    inputSchema: waitArgs,
  }, wrap((a: any, signal) => readEvents({ signal: signal ? AbortSignal.any([disconnected, signal]) : disconnected, callId: a.call_id, sinceSeq: a.since_seq, timeoutMs: toMs(a.timeout_s), wake: 'any' })));

  if (allowed('calls:context')) s.registerTool('get_call_context', {
    title: 'Call context (same payload as the call-start webhook)',
    description: 'call_id, direction, caller (inbound) / callee (outbound), objective, instructions, context_pack, started_at. Questions only carry call_id and operator_rules, so fetch this when you need the call background.',
    inputSchema: { call_id: z.string() },
  }, wrap((a: any) => { const r = calls.get(a.call_id); if (!r) throw new Error(`Unknown call ${a.call_id}`); return calls.callContext(r); }));

  if (allowed('system:write')) s.registerTool('set_default_context', {
    title: 'Set owner profile and global instructions',
    description: `Profile is only sent on outbound calls marked callee_is_owner=true. Instructions apply to agent conversations, excluding voicemail. Keep them free of private data. Omit both fields to read the current values. append=true adds to the existing text instead of replacing it.`,
    inputSchema: { profile: z.string().optional(), instructions: z.string().optional(), append: z.boolean().optional() },
  }, wrap((a: any) => (a.profile === undefined && a.instructions === undefined ? calls.defaults : calls.setDefaultContext(a))));

  if (allowed('system:read')) s.registerTool('get_base_prompt', {
    title: 'Read the base prompt',
    description: 'The agent\'s persona and rules (editable Markdown, read fresh for each agent conversation, excluding voicemail). Placeholders: {{AGENT_NAME}} {{OWNER}} {{NOW}} {{TZ}}, blocks {{#outbound}}..{{/outbound}} {{#inbound}} {{#disclosure_on}} {{#disclosure_off}}, and the code-filled sections {{CALL}} {{INSTRUCTIONS}} {{PROFILE}} {{CALLEE_RULE}} {{CONTEXT}} {{CONTACT}} {{PACK}} {{LIVE_UPDATES}}.',
    inputSchema: {},
  }, wrap(() => calls.getBasePrompt()));

  if (allowed('system:write')) s.registerTool('set_base_prompt', {
    title: 'Replace the base prompt',
    description: 'Store the base prompt in SQLite. This takes precedence over future file edits. Applies from the next call, no restart. Keep the {{...}} placeholders so call context still lands where you want it (any dropped section is appended at the end). reset=true restores the built-in default.',
    inputSchema: { text: z.string().optional(), reset: z.boolean().optional() },
  }, wrap((a: any) => calls.setBasePrompt(a.text, a.reset)));

  if (allowed('calls:read')) s.registerTool('list_calls', {
    title: 'List recent calls',
    description: 'Recent calls, newest first, inbound and outbound. Includes screened (rejected) gateway calls that were never answered.',
    inputSchema: { limit: z.number().int().optional() },
  }, wrap((a: any) => ({ calls: calls.list(a.limit ?? 20).map((r) => ({ call_id: r.id, call_mode:r.callMode, direction: r.direction, remote_party: r.remoteParty, status: r.status, outcome: r.outcome, created_at: r.createdAt, ended_at: r.endedAt, end_reason: r.endReason, screened_count: r.screenedCount })) })));

  if (allowed('system:write')) s.registerTool('set_inbound_context', {
    title: 'Set context for inbound calls',
    description: 'Standing instructions and context for calls the agent answers from an extension or gateway. Omit both to read the current values.',
    inputSchema: { instructions: z.string().optional(), context: z.string().optional() },
  }, wrap((a: any) => (a.instructions === undefined && a.context === undefined ? calls.inbound : calls.setInboundContext(a))));

  if (allowed('system:read')) s.registerTool('get_line_health', {
    title: 'Gateway line readiness',
    description: 'Check outgoing readiness and reasons before dialling. Degraded means SIP online with incomplete evidence, such as stale telemetry. SIP reachability cannot verify physical service or end-to-end audio. Does not authorise a call.',
    annotations: { readOnlyHint:true },
    inputSchema: {},
  }, wrap(() => getLineHealth(ari,calls,android)));

  if (allowed('system:read')) s.registerTool('get_system_status', {
    title: 'Telephony system status',
    description: 'Health of Asterisk/ARI, voice mode (mock or live), allowlist, real-world dialling flag and active calls.',
    inputSchema: {},
  }, wrap(async () => {
    let ext1001: unknown = 'unknown';
    const primary = config.system?.extensions.find(e=>e.number === '1001');
    if (!config.system || primary) {
      try { ext1001 = (await ari.endpoint('PJSIP', primary?.providerId ? primary.id : '1001')).state; } catch { /* unavailable */ }
    }
    const channels = await ari.req('GET', '/channels').catch(() => undefined);
    return {
      e2e_isolated: process.env.E2E_ISOLATED === 'true' && config.mode === 'mock'
        && config.mockUrl === 'ws://127.0.0.1:8091/v1/realtime'
        && !config.system && !config.callWebhookUrl && !config.androidGwEnabled && !config.realWorldDialling
        && config.handoffDefaultMode === 'off' && config.handoffInboundMode === 'off',
      ari_connected: ari.connected, voice_mode: config.mode, model: config.model, voice_provider: config.voiceProvider, live_key_present: !!(config.voiceProvider==='openai' ? config.openaiKey : config.xaiKey), agent_name: config.agentName, disclosure_greeting: config.disclosureGreeting,
      allowed_extensions: config.allowedExtensions, real_world_dialling: realWorldEnabled(), real_world_gate: 'make_call confirm=true; E.164 only; premium ranges and gateway country rules enforced', extension_1001_state: ext1001,
      extensions: config.system?.extensions.map(e=>({ number:e.number, name:e.name })),
      maintenance_locked: maintenanceLocked(),
      maintenance_idle: calls.idleForUpdate() && ari.connected && Array.isArray(channels) && channels.length === 0,
      active_calls: calls.activeCount(), pending_questions: calls.pendingQuestions().length, event_seq: calls.eventSeq, server_time: new Date().toISOString(), default_context_chars: calls.defaults.profile.length + calls.defaults.instructions.length,
    };
  }));

  return s;
}

export function startMcp(calls: CallManager, ari: Ari, android?:AndroidGateway): http.Server {
  const dir = config.dataDir;
  bootstrapMcpClient(dir, config.mcpToken);
  const server = http.createServer(async (req, res) => {
    const pathname = req.url?.split('?', 1)[0];
    if (pathname === '/healthz') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, ari: ari.connected })); return; }
    if (pathname !== '/mcp') { res.writeHead(404); res.end(); return; }
    const unauthorized = () => {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    };
    let client: ReturnType<typeof authenticateMcpClient>;
    try { client = authenticateMcpClient(dir, req.headers.authorization); }
    catch { return unauthorized(); }
    if (!client) return unauthorized();
    const clientId = client.id;
    const active = () => {
      try { return activeMcpClient(dir, clientId); }
      catch { return false; }
    };
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: POST only)' }, id: null })); return; }
    let body = '';
    let bytes = 0;
    req.setEncoding('utf8');
    try {
      for await (const chunk of req) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 1_000_000) { res.writeHead(413); res.end(); return; }
        body += chunk;
      }
    } catch {
      // A client may disconnect mid-upload. Keep serving other calls.
      res.destroy();
      return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { res.writeHead(400); res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null })); return; }
    // Stateless: new server + transport per request (state lives in CallManager).
    if (!active()) return unauthorized();
    const disconnected = new AbortController();
    let mcp: McpServer;
    try {
      mcp = buildServer(calls, ari, disconnected.signal, scope => client.scopes.includes(scope), active, clientId, client.agentId, android);
    } catch {
      res.writeHead(500);
      res.end();
      return;
    }
    const stopWatching = onMcpRevocation(dir, clientId, () => {
      disconnected.abort();
      res.destroy();
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      stopWatching();
      disconnected.abort();
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } catch {
      log('mcp', 'Unable to process MCP request.');
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }
  });
  server.requestTimeout = 30_000; server.keepAliveTimeout = 65_000; // cap request uploads only, allow long-poll responses; single JSON response (no SSE) so proxies never buffer
  server.listen(config.mcpPort, config.mcpHost, () => log('mcp', `MCP (Streamable HTTP) on ${config.mcpHost}:${config.mcpPort}/mcp - bearer auth required`));
  return server;
}
