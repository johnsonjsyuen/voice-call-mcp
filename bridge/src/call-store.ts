// One store per bridge. Active records take precedence over persisted snapshots.
import { carrierEstimate } from './rates.ts';
import { config, log } from './config.ts';
import { database, transaction } from './store.ts';
import { storedTurn, writeCall, writeQuestion } from './history-schema.ts';
import { TERMINAL, type CallEvent, type Runtime, type Role, type CallRecord, type OperatorQuestion } from './call-types.ts';

export class CallStore {
  private calls: Map<string, Runtime>;
  // Transcript data never enters the general event stream (calls:read).
  // Ring-first routes may move from a saved snapshot to a live session.
  private transcriptWaiters = new Map<string, Set<(role?: Role, partial?: boolean) => void>>();
  private emitEvent: (event: Omit<CallEvent, 'seq' | 'at'>) => void;

  constructor(calls: Map<string, Runtime>,
              emit: (event: Omit<CallEvent, 'seq' | 'at'>) => void) {
    this.calls = calls;
    this.emitEvent = emit;
  }

  get(callId: string): CallRecord | undefined {
    const live = this.calls.get(callId);
    if (live) return live.rec;
    if (!/^call_\d{14}_[a-f0-9]{6}$/.test(callId)) return undefined;
    const row = database().prepare('SELECT record FROM calls WHERE id = ?').get(callId);
    return row && JSON.parse(String(row.record));
  }

  list(limit = 20): CallRecord[] {
    const rows = database().prepare('SELECT record FROM calls ORDER BY created_at DESC LIMIT ?').all(Math.max(0, limit) + this.calls.size);
    const saved: CallRecord[] = rows.map(row => JSON.parse(String(row.record)));
    return [...[...this.calls.values()].map(rt => rt.rec), ...saved.filter(r => !this.calls.has(r.id))]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, Math.max(0, limit));
  }

  async readTranscript(callId: string, options: {
    sinceIndex?: number; roles?: Role[]; timeoutMs?: number; signal?: AbortSignal; sincePartialSeq?: number;
  } = {}) {
    let record = this.get(callId);
    if (!record) throw new Error(`Unknown call ${callId}`);
    const { sinceIndex = 0, roles, timeoutMs = 0, signal, sincePartialSeq } = options;
    signal?.throwIfAborted();
    let { transcript } = record;
    // Preserve snapshot reads from the end, anchoring negative offsets before waiting.
    const from = sinceIndex < 0 ? Math.max(0, transcript.length + sinceIndex) : sinceIndex;
    const matches = (role: Role) => !roles || roles.includes(role);
    const includesPartial = sincePartialSeq !== undefined && record.callMode === 'listen' && matches('caller');
    const partial = () => this.calls.get(callId)?.partialTranscript;
    const entries = () => {
      const slice = transcript.slice(from);
      return roles ? slice.filter(entry => matches(entry.role)) : slice;
    };
    let rows = entries();
    let timedOut = false;
    const partialChanged = includesPartial && (partial()?.seq ?? 0) !== sincePartialSeq;
    if (timeoutMs > 0 && !rows.length && !partialChanged && from <= transcript.length && !TERMINAL.includes(record.status)) {
      const waiters = this.transcriptWaiters.get(callId) ?? new Set<(role?: Role, partial?: boolean) => void>();
      this.transcriptWaiters.set(callId, waiters);
      timedOut = await new Promise<boolean>(resolve => {
        const finish = (expired: boolean) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          waiters.delete(wake);
          if (!waiters.size) this.transcriptWaiters.delete(callId);
          resolve(expired);
        };
        const abort = () => finish(false);
        const wake = (role?: Role, isPartial?: boolean) => {
          if ((!isPartial || includesPartial) && (!role || matches(role))) finish(false);
        };
        const timer = setTimeout(() => finish(true), timeoutMs);
        waiters.add(wake);
        signal?.addEventListener('abort', abort, { once: true });
      });
      signal?.throwIfAborted();
      record = this.get(callId);
      if (!record) throw new Error('The call is no longer available.');
      transcript = record.transcript;
      rows = entries();
    }
    const snapshot = includesPartial ? partial() : undefined;
    return {
      call_id: callId, status: record.status, next_index: transcript.length, entries: rows, timed_out: timedOut,
      ...(includesPartial ? {
        next_partial_seq: snapshot?.seq ?? 0,
        partial: TERMINAL.includes(record.status) ? null : snapshot?.entry ?? null,
      } : {}),
    };
  }

  setPartialTranscript(rt: Runtime, entry: NonNullable<Runtime['partialTranscript']>['entry']): void {
    const previous = rt.partialTranscript;
    if (previous?.entry?.item_id === entry?.item_id && previous?.entry?.text === entry?.text) return;
    rt.partialTranscript = { seq: (previous?.seq ?? 0) + 1, entry };
    this.transcriptWaiters.get(rt.rec.id)?.forEach(wake => wake('caller', true));
  }

  addTranscript(rt: Runtime, role: Role, text: string): void {
    const e = { t: new Date().toISOString(), role, text };
    rt.rec.transcript.push(e);
    this.save(rt);
    this.transcriptWaiters.get(rt.rec.id)?.forEach(wake => wake(role));
  }

  save(rt: Runtime): void {
    const rates = { minute:rt.speech?.costPerMinute ?? config.costPerMinute, item:rt.speech?.costPerTextItem ?? config.costPerTextItem };
    if (rt.grok || rt.outboundAnswer) {
      rt.rec.aiSeconds = (rt.grok?.seconds() ?? 0) + (rt.outboundAnswer?.seconds() ?? 0);
      rt.rec.textItems = (rt.grok?.textItems ?? 0) + (rt.outboundAnswer?.textItems() ?? 0);
    }
    const openai = rt.rec.decision?.provider==='openai';
    rt.rec.estimatedCostUsd = openai ? null : (rt.rec.aiSeconds / 60) * rates.minute + rt.rec.textItems * rates.item;
    this.persist(rt.rec,rt.ended,openai ? undefined : rates);
    if (rt.lastStatus !== rt.rec.status) {
      rt.lastStatus = rt.rec.status;
      const terminal = TERMINAL.includes(rt.rec.status);
      this.emitEvent({ type: terminal ? 'call_ended' : 'status', call_id: rt.rec.id, status: rt.rec.status, end_reason: rt.rec.endReason });
    }
  }

  persist(record: CallRecord, finished = false, rates?: { minute:number; item:number }): void {
    if (TERMINAL.includes(record.status)) this.transcriptWaiters.get(record.id)?.forEach(wake => wake());
    try {
      transaction(db => writeCall(db,record,finished ? this.markdown(record) : null,rates));
    } catch { log('store', 'Could not save call. Check database permissions and free space.'); }
  }

  saveQuestion(q: OperatorQuestion): void {
    try {
      writeQuestion(database(),q);
    } catch { log('store', 'Could not save operator question. Check database permissions and free space.'); }
  }

  private markdown(r: CallRecord): string {
    const carrier = carrierEstimate(r);
    const lines = [`# ${r.id}`, '', `- Direction: ${r.direction}`, `- Party: ${r.remoteParty}`, `- Status: ${r.status} (${r.endReason ?? ''})`,
      `- Mode: ${r.mode}`, ...(r.handoff ? [`- Handoff: ${r.handoff.mode} ${r.handoff.state}${r.handoff.failedReason ? ` (${r.handoff.failedReason})` : ''}${r.handoff.message ? `; message from ${r.handoff.message.from}: ${r.handoff.message.message}${r.handoff.message.callback_number ? ` (call back ${r.handoff.message.callback_number})` : ''}` : ''}`] : []), `- Objective: ${r.objective}`, `- Outcome: ${r.outcome ?? '-'}`, `- Summary: ${r.summary ?? '-'}`,
      `- Follow-ups: ${r.followUps.join('; ') || '-'}`, `- AI session: ${r.aiSeconds.toFixed(1)} s, text inputs ${r.textItems}, estimate (USD): ${r.estimatedCostUsd?.toFixed(4) ?? 'unavailable'}`,
      ...(carrier ? [`- Carrier (${r.gateway}): ${carrier.connected_seconds} s, est. ${carrier.estimated_cost ?? 'unknown'} ${carrier.currency}`] : []),
      '', '## Transcript', '',
      ...r.transcript.map(storedTurn).map((e) => `- \`${e.t.slice(11, 19)}\` **${e.role}**: ${e.text}`)];
    return lines.join('\n') + '\n';
  }
}
