import { useCallback, useEffect, useRef, useState } from 'react';
import type { BoundSession } from './client';
import type { AgentEvent, Decision } from './contract';
import { readContext, type AgentTarget, type Prepared, type Review } from './targets';
import { isDatabaseTool, type ProposalChange, type ReadTool } from './tools';

/** A proposal on screen: being checked, waiting for the user, or settled (with how, for the user to see why). */
export type ProposalView =
  | { id: string; summary: string; tool: ProposalChange['tool']; state: 'checking' }
  | { id: string; summary: string; state: 'ready'; review: Review }
  | { id: string; summary: string; tool: ProposalChange['tool']; state: 'settled'; outcome: Decision; detail: string; review?: Review };

interface Pending { id: string; revision: number; change: ProposalChange; session: BoundSession; prepared: Prepared | null }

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

/**
 * Answers an agent session's context reads from its target and walks its proposals through review. A proposal is
 * applied at most once, by Apply or Auto, and only at the revision it was made against: an edit by the user
 * or another agent makes it stale, which the agent hears about at once.
 */
export function useAgentTarget(target: AgentTarget) {
  const [view, setView] = useState<ProposalView | null>(null);
  const [error, setError] = useState('');
  /** The tool call being answered right now, shown while it runs. */
  const [activity, setActivity] = useState<string | null>(null);
  const [closed, setClosed] = useState(() => target.binding.revision() === null);
  const pending = useRef<Pending | null>(null);
  const settled = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  /** Takes a proposal out of review exactly once; later clicks, retries and edits find it claimed. */
  const claim = useCallback((entry: Pending) => {
    if (settled.current.has(entry.id)) return false;
    settled.current.add(entry.id);
    if (pending.current?.id === entry.id) pending.current = null;
    return true;
  }, []);

  const report = useCallback(async (entry: Pending, decision: Decision, detail: string, review?: Review) => {
    if (mounted.current) setView({ id: entry.id, summary: entry.change.summary, tool: entry.change.tool, state: 'settled', outcome: decision, detail, review });
    try {
      // An accepted proposal was applied at the revision it was made against; report that one.
      await entry.session.resolve(entry.id, decision, decision === 'accept' ? entry.revision : target.binding.revision() ?? entry.revision, detail);
    } catch {
      if (mounted.current) setError('The agent session ended before it heard the outcome.');
    }
  }, [target]);
  const settle = useCallback((entry: Pending, decision: Decision, detail: string, review?: Review) =>
    claim(entry) ? report(entry, decision, detail, review) : Promise.resolve(), [claim, report]);

  /** Handles one event from a poll; resolves once any read was answered or proposal checked. */
  const handle = useCallback(async (session: BoundSession, event: AgentEvent, signal: AbortSignal) => {
    if (event.type === 'tool.request' && !isDatabaseTool(event.tool)) {
      setActivity(readLabels[event.tool]);
      try {
        const { revision, result } = await readContext(target, event.tool, signal);
        await session.answer(event.call, revision, result);
      } finally { if (mounted.current) setActivity(null); }
    } else if (event.type === 'proposal') {
      const entry: Pending = { id: event.proposal, revision: event.revision, change: event.change, session, prepared: null };
      pending.current = entry;
      setError('');
      setView({ id: entry.id, summary: entry.change.summary, tool: entry.change.tool, state: 'checking' });
      const prepared = await target.prepare(event.change, event.revision, signal);
      if (pending.current !== entry) return;
      entry.prepared = prepared;
      if (prepared.status === 'ready') setView({ id: entry.id, summary: entry.change.summary, state: 'ready', review: prepared.review });
      else await settle(entry, prepared.status, prepared.detail, 'review' in prepared ? prepared.review : undefined);
    } else if (event.type === 'turn.completed' || event.type === 'session.closed') {
      // The provider gave up on its call (interrupt, timeout, closed conversation): nothing is left to apply.
      const entry = pending.current;
      if (entry) {
        pending.current = null;
        settled.current.add(entry.id);
        setView(current => current?.id === entry.id ? null : current);
      }
    }
  }, [target, settle]);

  // A proposal waiting for review goes stale as soon as its document changes, and is dropped when it closes. The
  // session closes with its document (BoundSession), so a dropped proposal is not reported to the provider.
  useEffect(() => target.binding.subscribe(() => {
    const entry = pending.current;
    if (target.binding.revision() === null) {
      setClosed(true);
      if (entry && claim(entry)) {
        setView({ id: entry.id, summary: entry.change.summary, tool: entry.change.tool, state: 'settled', outcome: 'invalid', detail: 'The document was closed; nothing was applied.' });
      }
      return;
    }
    if (entry?.prepared?.status === 'ready' && target.binding.revision() !== entry.revision) {
      void settle(entry, 'stale', 'The document changed after this was proposed.', entry.prepared.review);
    }
  }), [target, settle, claim]);

  const decide = useCallback((decision: 'accept' | 'reject' | 'auto') => {
    const entry = pending.current;
    if (!entry || entry.prepared?.status !== 'ready') return;
    const { review, apply } = entry.prepared;
    // Claimed before applying: a repeated click, a retried call or the edit the apply itself makes cannot settle it again.
    if (!claim(entry)) return;
    if (decision === 'reject') { void report(entry, 'reject', 'The user rejected the proposal.', review); return; }
    const applied = apply({ focus: decision === 'accept' });
    if (applied.ok) void report(entry, 'accept', applied.message, review);
    else void report(entry, applied.decision, applied.detail, review);
  }, [claim, report]);

  const dismiss = useCallback(() => setView(current => current?.state === 'settled' ? null : current), []);
  return { view, error, activity, closed, handle, decide, dismiss };
}
