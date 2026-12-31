import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { BoundSession } from './client';
import type { AgentEvent, Decision } from './contract';
import { DocumentGrant, readContext, type AgentTarget, type Prepared, type Review } from './targets';
import { untouchedSince } from '../editor/focus';
import { isDatabaseTool, proposalSql, type ProposalChange, type ReadTool } from './tools';

/** A proposal on screen: being checked, waiting for the user, decided but not yet
 *  heard by the agent, or settled (with how, for the user to see why). */
export type ProposalView = { id: string; summary: string; /** The query its message was about; it never changes. */ query: string | null } & (
  | { tool: ProposalChange['tool']; state: 'checking' }
  | { state: 'ready'; review: Review; /** Why it was not applied without the user, who can still press Apply. */ held?: string }
  | { tool: ProposalChange['tool']; state: 'unsent' | 'settled'; outcome: Decision; detail: string; review?: Review;
      /** The SQL it proposed, still useful when it was not applied; null for a model. */
      sql: string | null });

interface Outcome { decision: Decision; detail: string; review?: Review }
interface Pending {
  id: string; revision: number; change: ProposalChange; query: string | null; session: BoundSession; prepared: Prepared | null;
  /** How it was settled. From here on it is only reported, never applied again. */
  outcome?: Outcome;
  sending?: boolean;
}

const settledView = ({ id, change, query }: Pending, { decision, detail, review }: Outcome, state: 'unsent' | 'settled' = 'settled'): ProposalView =>
  ({ id, summary: change.summary, query, tool: change.tool, state, outcome: decision, detail, review, sql: proposalSql(change) });

const outcomeText: Record<Decision, string> = {
  accept: 'Applied.', reject: 'Rejected. The document is unchanged.',
  stale: 'Outdated: the document changed after this was proposed. The agent was told to read it again.',
  invalid: 'Could not be applied. The agent was told why; nothing changed.',
};
export const describeOutcome = (outcome: Decision) => outcomeText[outcome];

const readLabels: Record<ReadTool, string> = {
  read_sql_context: 'Reading the shared SQL', read_console_context: 'Reading the console', read_model: 'Reading the model',
  read_model_types: 'Reading the data types',
};

const rowsWithdrawn = { error: 'sharing_changed', message: 'The user stopped sharing result rows. Read the console again.' };

/**
 * Answers an agent session's context reads from its target and walks its proposals through review. A proposal is
 * applied at most once, by Apply or Auto, and only while its target says it still applies: an edit by the user or
 * another agent makes it stale, and closing its query makes it invalid, which the agent hears about at once.
 * `shown` tells whether the conversation is on screen. Applying takes the user to the change only when they pressed Apply
 * there and have done nothing else since. Auto never moves the keyboard; it only brings a new query into view, for a user
 * who still waits for the answer.
 */
export function useAgentTarget(target: AgentTarget, shown: boolean, onExpired: (id: string, change: ProposalChange) => void) {
  const [view, setView] = useState<ProposalView | null>(null);
  const [error, setError] = useState('');
  /** The tool call being answered right now, shown while it runs. */
  const [activity, setActivity] = useState<string | null>(null);
  const pending = useRef<Pending | null>(null);
  const settled = useRef(new Set<string>());
  /** Watches what the user does after they pressed Apply, until that is applied or given up. */
  const press = useRef<AbortController | null>(null);
  const [grant] = useState(() => new DocumentGrant());
  const mounted = useRef(true);
  const onScreen = useRef(shown);
  useLayoutEffect(() => { onScreen.current = shown; }, [shown]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; press.current?.abort(); }; }, []);

  /** Takes a proposal out of review exactly once; later clicks, retries and edits find it claimed. */
  const claim = useCallback((entry: Pending) => {
    if (settled.current.has(entry.id)) return false;
    settled.current.add(entry.id);
    return true;
  }, []);

  const expire = useCallback((entry: Pending) => {
    if (pending.current !== entry || !mounted.current) return;
    press.current?.abort();
    pending.current = null;
    settled.current.add(entry.id);
    setError('');
    if (entry.outcome?.decision === 'accept') {
      // Applied, but the agent stopped waiting before it heard so. Offering the change again would be wrong.
      setView(settledView(entry, entry.outcome));
      setError('The change was applied, but the agent stopped waiting before it heard that.');
      return;
    }
    setView(current => current?.id === entry.id ? null : current);
    onExpired(entry.id, entry.change);
  }, [onExpired]);

  /** Takes the pending proposal off the screen. A claim that is still on its way finds it gone and applies nothing. */
  const drop = useCallback(() => {
    const entry = pending.current;
    if (!entry) return;
    press.current?.abort();
    pending.current = null;
    settled.current.add(entry.id);
    setError('');
    setView(current => current?.id === entry.id ? null : current);
  }, []);
  /** Stop: withdraws a proposal that is not decided yet. A decided one is still being reported. */
  const withdraw = useCallback(() => { if (!pending.current?.outcome) drop(); }, [drop]);
  /** The turn or its session is over: an open proposal goes away, a decided one stays as it was settled, with nothing left to send. */
  const finish = useCallback(() => {
    const entry = pending.current;
    if (!entry?.outcome) { drop(); return; }
    pending.current = null;
    setView(settledView(entry, entry.outcome));
    setError(entry.outcome.decision === 'accept' ? 'The change was applied, but the agent stopped before it heard that.'
      : 'The agent stopped before it heard the outcome.');
  }, [drop]);

  /** Tells the agent how a proposal was settled. When that fails the user can send the same outcome again. */
  const deliver = useCallback(async (entry: Pending) => {
    const { outcome } = entry;
    if (!outcome || entry.sending) return;
    if (!entry.session.hasProposal(entry.id)) {
      if (pending.current === entry && mounted.current) finish();
      return;
    }
    entry.sending = true;
    try {
      // An accepted proposal was applied at the revision it was made against; report that one.
      const events = await entry.session.resolve(entry.id, outcome.decision,
        outcome.decision === 'accept' ? entry.revision : target.binding.revision() ?? entry.revision, outcome.detail);
      if (events.some(event => event.type === 'proposal.expired')) { expire(entry); return; }
      if (pending.current !== entry || !mounted.current || !events.some(event => event.type === 'proposal.resolved')) return;
      pending.current = null;
      setError('');
      setView(settledView(entry, outcome));
    } catch {
      if (pending.current !== entry || !mounted.current) return;
      if (!entry.session.hasProposal(entry.id)) { finish(); return; }
      setView(settledView(entry, outcome, 'unsent'));
      setError('Could not tell the agent the outcome. Send it again.');
    } finally { entry.sending = false; }
  }, [target, expire, finish]);
  const report = useCallback((entry: Pending, decision: Decision, detail: string, review?: Review) => {
    entry.outcome = { decision, detail, review };
    return deliver(entry);
  }, [deliver]);
  const settle = useCallback((entry: Pending, decision: Decision, detail: string, review?: Review) =>
    claim(entry) ? report(entry, decision, detail, review) : Promise.resolve(), [claim, report]);

  const resend = useCallback(() => { if (pending.current) void deliver(pending.current); }, [deliver]);

  const refusal = useCallback(({ session, change, revision }: Pending) =>
    target.closed?.(change) ?? grant.refusal(session, change, revision), [target, grant]);

  /** Handles one event from a poll of the turn about `query`; resolves once any read was answered or proposal checked. */
  const handle = useCallback(async (session: BoundSession, event: AgentEvent, signal: AbortSignal, query: string | null) => {
    if (event.type === 'tool.request' && !isDatabaseTool(event.tool)) {
      setActivity(readLabels[event.tool]);
      try {
        const delivered = grant.reading(session, event.tool);
        const { revision, result } = await readContext(target, event.tool, signal);
        let shared = false;
        // Asked when the answer is about to be sent: until then the turn can end, and the user can close the query or stop sharing rows.
        const events = await session.answer(event.call, revision, () => {
          if (signal.aborted || !session.pending(event.call) || target.binding.revision() === null) return null;
          const closed = result.error ? null : target.closedRead?.();
          const answer = closed ? { error: closed.code, message: closed.message }
            : result.sampleShared === true && !target.sample?.get() ? rowsWithdrawn : result;
          shared = !answer.error;
          return answer;
        });
        if (shared && events.some(item => item.type === 'tool.answered')) delivered(revision);
      } finally { if (mounted.current) setActivity(null); }
    } else if (event.type === 'proposal.expired') {
      const entry = pending.current;
      if (entry?.id === event.proposal) expire(entry);
    } else if (event.type === 'proposal') {
      const entry: Pending = { id: event.proposal, revision: event.revision, change: event.change, query, session, prepared: null };
      pending.current = entry;
      setError('');
      if (!session.hasProposal(entry.id)) return;
      setView({ id: entry.id, summary: entry.change.summary, query, tool: entry.change.tool, state: 'checking' });
      const refused = refusal(entry);
      if (refused) { await settle(entry, refused.decision, refused.detail); return; }
      const prepared = await target.prepare(event.change, event.revision, signal);
      if (pending.current !== entry) return;
      entry.prepared = prepared;
      if (prepared.status === 'ready') setView({ id: entry.id, summary: entry.change.summary, query, state: 'ready', review: prepared.review });
      else await settle(entry, prepared.status, prepared.detail, 'review' in prepared ? prepared.review : undefined);
    } else if (event.type === 'turn.completed' || event.type === 'session.closed') {
      // The provider gave up on its call (interrupt, timeout, closed conversation): nothing is left to apply.
      finish();
    }
  }, [target, grant, refusal, settle, expire, finish]);

  // A proposal waiting for review is settled as soon as it no longer applies, and dropped when its workspace closes. The
  // session closes with the workspace (BoundSession), so a dropped proposal is not reported to the provider.
  useEffect(() => target.binding.subscribe(() => {
    const entry = pending.current;
    if (target.binding.revision() === null) { drop(); return; }
    if (entry?.prepared?.status !== 'ready') return;
    const reason = entry.prepared.outdated();
    if (reason) void settle(entry, reason.decision, reason.detail, entry.prepared.review);
  }), [target, settle, drop]);

  /** `waits`, for Auto: whether the user has only waited for the answer since they sent the message. */
  const decide = useCallback(async (id: string, decision: 'accept' | 'reject' | 'auto', waits?: () => boolean) => {
    const entry = pending.current;
    if (entry?.id !== id || entry.prepared?.status !== 'ready') return;
    const { review, apply, held } = entry.prepared;
    // Claimed before applying: a repeated click, a retried call or the edit the apply itself makes cannot settle it again.
    if (!claim(entry)) return;
    /** Applying it now would change what the user's next Run sends. It stays open for them; nothing is tried again by itself. */
    const hold = (detail: string) => {
      settled.current.delete(entry.id);
      setView(current => current?.id === entry.id && current.state === 'ready' ? { ...current, held: detail } : current);
    };
    const reason = decision === 'auto' ? held?.() : null;
    if (reason) { hold(reason); return; }
    if (decision === 'reject') { void report(entry, 'reject', 'The user rejected the proposal.', review); return; }
    const untouched = decision === 'accept' ? untouchedSince() : null;
    press.current = untouched;
    try {
      if (entry.session.requiresProposalClaim) {
        const claimed = await entry.session.claimProposal(entry.id).catch(() => false);
        if (!claimed) {
          // Without an expiry from the helper Claude may still be waiting, so the user can decide again.
          if (!entry.session.hasProposal(entry.id)) expire(entry);
          else if (mounted.current && pending.current === entry) {
            settled.current.delete(entry.id);
            setError('Could not confirm the proposal. Try again.');
          }
          return;
        }
        setError('');
      }
      if (!mounted.current || pending.current !== entry || !entry.session.hasProposal(entry.id)) return;
      // Another read may have withdrawn the permission since the review started.
      const refused = refusal(entry);
      if (refused) { void report(entry, refused.decision, refused.detail, review); return; }
      const applied = apply({ focus: untouched?.signal.aborted === false && onScreen.current, show: onScreen.current && !!waits?.() });
      if (applied.ok) void report(entry, 'accept', applied.message, review);
      // Also after a claim: the provider still waits, has heard nothing, and takes another claim.
      else if (applied.decision === 'held') hold(applied.detail);
      else void report(entry, applied.decision, applied.detail, review);
    } finally { untouched?.abort(); }
  }, [refusal, claim, report, expire]);

  /** Takes a settled proposal off the screen, with what was said about it. */
  const dismiss = useCallback(() => {
    if (pending.current) return;
    setView(null);
    setError('');
  }, []);
  return { view, error, activity, handle, decide, resend, withdraw, finish, dismiss };
}
