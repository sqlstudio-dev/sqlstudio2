import { Fragment, useEffect, useRef, useState } from 'react';
import { assistantClient, type BoundSession } from '../assistant/client';
import { providerLabels, type AgentEvent, type SharedSql } from '../assistant/contract';
import { Modal } from './ui/Modal';

const names = { codex: 'Codex', claude: 'Claude Code', fixture: 'Test provider' };
const messages: Record<string, string> = {
  ...providerLabels, login_failed: 'Could not open the ChatGPT sign-in page. Try signing in again.',
  provider_exited: 'Codex stopped. Close the dialog and reopen it to reconnect.',
  provider_failed: 'Codex could not complete this request. Check the connection and try again.',
  provider_timeout: 'Codex timed out. Check the connection and try again.',
};
const explain = (error: unknown) => messages[error instanceof Error ? error.message : ''] ?? 'Could not reach Codex. Check the desktop runtime and try again.';

export function AgentAvailability({ selection, onClose }: { selection?: SharedSql | null; onClose: () => void }) {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof assistantClient.availability>> | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [login, setLogin] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const next = await assistantClient.availability();
        if (!active) return;
        setStatus(next);
        const state = next.providers.find(p => p.id === 'codex')?.state;
        if (login && (state === 'signed_out' || state === 'unsupported_account')) timer = setTimeout(() => void check(), 2000);
        else setLogin(false);
      } catch {
        if (active) {
          setStatus({ providers: [], message: 'Could not reach the local assistant helper. Check the desktop Python runtime.' });
          setLogin(false);
        }
      }
    };
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [refresh, login]);
  const state = status?.providers.find(p => p.id === 'codex')?.state;
  const signIn = async () => {
    setError('');
    try { await assistantClient.request('signIn', { provider: 'codex' }); setLogin(true); }
    catch (e) { setError(explain(e)); }
  };
  return <Modal title="Local agents" onClose={onClose} panelClassName="agent-dialog">
    {status?.providers.length ? <dl className="model-inspector-facts">{status.providers.map(provider =>
      <Fragment key={provider.id}><dt>{names[provider.id]}</dt><dd>{providerLabels[provider.state]}</dd></Fragment>)}</dl>
      : <p role="status">{status?.message ?? 'Checking local agents…'}</p>}
    {(state === 'signed_out' || state === 'unsupported_account' || state === 'login_failed') && <button className="secondary-button" onClick={() => void signIn()}>
      {login ? 'Reopen ChatGPT sign-in' : 'Sign in with ChatGPT'}</button>}
    {login && <p role="status">Complete sign-in in your browser.</p>}
    {state && state !== 'ready' && <button className="secondary-button" onClick={() => setRefresh(n => n + 1)}>Check again</button>}
    {error && <p role="alert">{error}</p>}
    {state === 'ready' && (selection ? <CodexQuery selection={selection} /> : <p>Open a SQL query to ask Codex about it.</p>)}
  </Modal>;
}

function CodexQuery({ selection }: { selection: SharedSql }) {
  const session = useRef<BoundSession | null>(null);
  const mounted = useRef(false);
  const [prompt, setPrompt] = useState('');
  const [answer, setAnswer] = useState('');
  const [phase, setPhase] = useState<'idle' | 'starting' | 'running' | 'stopping'>('idle');
  const [proposal, setProposal] = useState<Extract<AgentEvent, { type: 'proposal' }> | null>(null);
  const [message, setMessage] = useState('');
  const [deciding, setDeciding] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void session.current?.close().catch(() => undefined);
      session.current = null;
    };
  }, []);

  const failed = (e: unknown) => {
    void session.current?.close().catch(() => undefined);
    session.current = null;
    setMessage(explain(e)); setPhase('idle'); setProposal(null);
  };
  const start = async () => {
    setPhase('starting'); setMessage(''); setAnswer(''); setProposal(null);
    try {
      const current = session.current ?? await assistantClient.open('codex', selection.binding);
      if (!mounted.current) { await current.close(); return; }
      session.current = current;
      await current.start(prompt);
      if (mounted.current) setPhase('running');
    } catch (e) { if (mounted.current) failed(e); }
  };
  useEffect(() => {
    const current = session.current;
    if (phase !== 'running' || !current || proposal) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const events = await current.poll();
        if (!active) return;
        for (const e of events) {
          if (e.type === 'text.delta') setAnswer(previous => (previous + e.text).slice(-65536));
          if (e.type === 'tool.request') {
            if (selection.binding.revision() !== selection.revision) {
              await current.cancel();
              if (active) { setPhase('idle'); setMessage('The query changed. Reopen Local agents to share its current selection.'); }
              return;
            }
            await current.answer(e.call, selection.sql);
          }
          if (e.type === 'proposal') { setProposal(e); return; }
          if (e.type === 'turn.completed') {
            setPhase('idle');
            if (e.reason) setMessage(messages[e.reason]);
            return;
          }
        }
        if (active) timer = setTimeout(() => void poll(), events.length ? 0 : 100);
      } catch (e) { if (active) failed(e); }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [phase, proposal, selection]);
  const stop = async () => {
    setPhase('stopping');
    try { await session.current?.cancel(); setProposal(null); setPhase('idle'); setMessage('Turn stopped.'); }
    catch (e) { failed(e); }
  };
  const decide = async (choice: 'accept' | 'reject') => {
    if (!session.current || !proposal) return;
    setDeciding(true);
    try {
      const events = await session.current.resolve(proposal.proposal, choice);
      const resolved = events.find(e => e.type === 'proposal.resolved');
      if (!mounted.current) return;
      if (resolved?.outcome === 'stale' || (resolved?.outcome === 'accept' && !selection.replace(proposal.summary)))
        setMessage('The query changed. Reopen Local agents to share its current selection.');
      else if (resolved?.outcome === 'accept') setMessage('Replacement applied to the query.');
      setProposal(null);
    } catch (e) { failed(e); }
    finally { setDeciding(false); }
  };
  if (selection.sql.length > 4096) return <p>Select up to 4,096 characters of SQL to share with Codex.</p>;
  return <section className="agent-query" aria-label="Codex query">
    <details><summary>SQL shared from {selection.title}</summary><pre>{selection.sql}</pre></details>
    <label>Ask Codex<textarea value={prompt} maxLength={4096} onChange={event => setPrompt(event.target.value)} /></label>
    {phase === 'idle' ? <button className="run-button" disabled={!prompt.trim() || selection.binding.revision() !== selection.revision}
      onClick={() => void start()}>Send to Codex</button> : <button className="secondary-button" disabled={phase !== 'running' || deciding}
      onClick={() => void stop()}>{phase === 'starting' ? 'Starting Codex…' : 'Stop turn'}</button>}
    {answer && <pre aria-label="Codex reply">{answer}</pre>}
    {proposal && <section aria-label="Proposed SQL"><h3>Proposed replacement</h3><pre>{proposal.summary}</pre>
      <button className="secondary-button" disabled={deciding} onClick={() => void decide('reject')}>Reject</button>
      <button className="run-button" disabled={deciding} onClick={() => void decide('accept')}>Apply to query</button></section>}
    {message && <p role="status">{message}</p>}
  </section>;
}
