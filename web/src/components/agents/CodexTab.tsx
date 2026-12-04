import { useEffect, useRef, useState } from 'react';
import type { AgentStatus } from '../../assistant/agentTabs';
import { assistantClient, type BoundSession } from '../../assistant/client';
import { providerLabels } from '../../assistant/contract';
import type { AgentTarget } from '../../assistant/targets';
import { useAgentTarget } from '../../assistant/useAgentTarget';
import { ProposalReview } from '../ProposalReview';

const messages: Record<string, string> = {
  ...providerLabels,
  provider_exited: 'Codex stopped. Send again to start a new conversation.',
  provider_failed: 'Codex could not complete this request. Check the connection and send again.',
  provider_timeout: 'Codex timed out. Check the connection and send again.',
  session_limit: 'Too many agent sessions are open. Close one and send again.',
};
const explain = (error: unknown) => messages[error instanceof Error ? error.message : ''] ?? 'Could not reach Codex. Check the desktop runtime and send again.';

type Phase = 'idle' | 'starting' | 'running' | 'stopping';

/**
 * One Codex conversation bound to its target. Its session (one Codex app-server process and thread) lives as long as
 * the tab, so later turns keep the conversation's provider-side history; another tab never shares it.
 */
export function CodexTab({ target, onStatus }: { target: AgentTarget; onStatus: (status: AgentStatus) => void }) {
  const session = useRef<BoundSession | null>(null);
  const mounted = useRef(false);
  const [prompt, setPrompt] = useState('');
  const [answer, setAnswer] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [stopped, setStopped] = useState(false);
  const { view, error, activity, closed, handle, decide, dismiss } = useAgentTarget(target);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void session.current?.close().catch(() => undefined);
      session.current = null;
    };
  }, []);

  const status: AgentStatus = closed ? 'closed' : view?.state === 'ready' || view?.state === 'checking' ? 'review'
    : phase === 'starting' ? 'starting' : phase !== 'idle' ? 'running' : failed ? 'failed' : stopped ? 'stopped' : 'idle';
  useEffect(() => { onStatus(status); }, [onStatus, status]);

  const fail = (e: unknown) => {
    void session.current?.close().catch(() => undefined);
    session.current = null;
    setMessage(explain(e)); setPhase('idle'); setFailed(true);
  };
  const start = async () => {
    setPhase('starting'); setMessage(''); setFailed(false); setStopped(false); setAnswer(''); dismiss();
    try {
      const current = session.current ?? await assistantClient.open('codex', target.binding);
      if (!mounted.current) { await current.close(); return; }
      session.current = current;
      await current.start(prompt);
      if (mounted.current) { setPhase('running'); setPrompt(''); }
    } catch (e) { if (mounted.current) fail(e); }
  };
  useEffect(() => {
    const current = session.current;
    if (phase !== 'running' || !current) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const events = await current.poll();
        for (const e of events) {
          if (controller.signal.aborted) return;
          if (e.type === 'text.delta') setAnswer(previous => (previous + e.text).slice(-65536));
          await handle(current, e, controller.signal);
          if (e.type === 'turn.completed') {
            setPhase('idle');
            if (e.reason) { setMessage(messages[e.reason]); setFailed(true); }
            return;
          }
        }
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), events.length ? 0 : 100);
      } catch (e) { if (!controller.signal.aborted) fail(e); }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [phase, handle]);
  const stop = async () => {
    const current = session.current;
    if (!current) return;
    setPhase('stopping');
    try {
      for (const e of await current.cancel()) await handle(current, e, new AbortController().signal);
      if (mounted.current) { setPhase('idle'); setStopped(true); setMessage('Turn stopped. The conversation continues with your next message.'); }
    } catch (e) { if (mounted.current) fail(e); }
  };

  return <section className="agent-query" aria-label={`Codex conversation about ${target.title}`}>
    {closed ? <p role="status">{target.title} was closed. This conversation has ended; close the tab.</p> : <>
      <label>Ask Codex<textarea value={prompt} maxLength={4096} disabled={phase !== 'idle'} onChange={event => setPrompt(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && prompt.trim() && phase === 'idle') void start(); }} /></label>
      <div className="agent-actions">
        {phase === 'idle' ? <button type="button" className="run-button" disabled={!prompt.trim()} onClick={() => void start()}>Send to Codex</button>
          : <button type="button" className="secondary-button" disabled={phase !== 'running'} onClick={() => void stop()}>
            {phase === 'starting' ? 'Starting Codex…' : phase === 'stopping' ? 'Stopping…' : 'Stop'}</button>}
      </div>
    </>}
    {activity && <p role="status" className="agent-activity">{activity}…</p>}
    {answer && <pre aria-label="Codex reply" aria-live="polite">{answer}</pre>}
    {view && <ProposalReview view={view} onDecide={decide} onDismiss={dismiss} />}
    {error && <p role="alert">{error}</p>}
    {message && <p role={failed ? 'alert' : 'status'}>{message}</p>}
  </section>;
}
