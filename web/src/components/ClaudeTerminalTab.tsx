import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { assistantClient, type BoundSession } from '../assistant/client';
import type { AgentStatus } from '../assistant/agentTabs';
import { providerLabels } from '../assistant/contract';
import type { AgentTarget } from '../assistant/targets';
import { useAgentTarget } from '../assistant/useAgentTarget';
import { ProposalReview } from './ProposalReview';

/** An interactive Claude Code terminal bound to one target; its MCP endpoint offers only that target's tools. */
export default function ClaudeTerminalTab({ target, onStatus }: { target: AgentTarget; onStatus: (status: AgentStatus) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<BoundSession | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState('');
  const [message, setMessage] = useState('');
  const [connected, setConnected] = useState(false);
  const { view, error, activity, closed, handle, decide, dismiss } = useAgentTarget(target);
  const status: AgentStatus = closed ? 'closed' : failure ? 'failed' : view?.state === 'ready' || view?.state === 'checking' ? 'review'
    : connected ? 'running' : 'starting';
  useEffect(() => { onStatus(status); }, [onStatus, status]);
  useEffect(() => {
    const element = host.current!;
    const controller = new AbortController();
    let active = true;
    let current: BoundSession | undefined;
    let term: Terminal | undefined;
    let observer: ResizeObserver | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const release = () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
      observer?.disconnect();
      term?.dispose();
      term = undefined;
      if (current) void current.close().catch(() => undefined);
      session.current = null;
      setConnected(false);
    };
    const failed = (error: unknown) => {
      if (!active) return;
      const code = error instanceof Error ? error.message : '';
      setFailure(Object.hasOwn(providerLabels, code) ? providerLabels[code as keyof typeof providerLabels]
        : 'Claude Code disconnected. Reopen the terminal to start a new session.');
      release();
    };
    const open = async () => {
      try {
        current = await assistantClient.open('claude', target.binding);
        if (!active) { await current.close(); return; }
        session.current = current;
        setConnected(true);
        const terminal = new Terminal({ scrollback: 1000, fontSize: 13, screenReaderMode: true, allowProposedApi: false });
        term = terminal;
        const fit = new FitAddon();
        terminal.loadAddon(fit);
        terminal.open(element);
        let buffered = '';
        let sending = false;
        const send = async () => {
          if (sending) return;
          sending = true;
          try {
            while (active && buffered) {
              const end = /[\uD800-\uDBFF]/.test(buffered.charAt(4095)) ? 4095 : 4096;
              const chunk = buffered.slice(0, end);
              buffered = buffered.slice(end);
              await current!.input(chunk);
            }
          } catch (e) { failed(e); } finally { sending = false; }
        };
        terminal.onData(text => {
          if (buffered.length + text.length > 65536) { setMessage('Paste up to 65,536 characters at once.'); return; }
          buffered += text;
          void send();
        });
        terminal.onResize(({ cols, rows }) => { void current!.resize(cols, rows).catch(failed); });
        const resize = () => {
          if (element.clientWidth === 0 || !active) return;
          const size = fit.proposeDimensions();
          if (size) terminal.resize(Math.max(2, Math.min(500, size.cols)), Math.max(2, Math.min(200, size.rows)));
        };
        observer = new ResizeObserver(resize);
        observer.observe(element);
        resize();
        terminal.focus();
        const poll = async () => {
          try {
            const events = await current!.poll();
            for (const e of events) {
              if (!active) return;
              if (e.type === 'terminal.output') terminal.write(e.text);
              else await handle(current!, e, controller.signal);
            }
            if (active) timer = setTimeout(() => void poll(), events.length ? 0 : 55);
          } catch (e) { failed(e); }
        };
        void poll();
      } catch (e) { failed(e); }
    };
    timer = setTimeout(() => void open(), 0);
    return release;
  }, [target, attempt, handle]);

  return <section aria-label="Claude Code terminal">
    <div className="claude-terminal" ref={host} onKeyDown={e => e.stopPropagation()} />
    {failure && <p role="alert">{failure}</p>}
    {failure ? <button className="secondary-button" onClick={() => { setFailure(''); setMessage(''); setAttempt(n => n + 1); }}>Retry terminal</button>
      : <button className="secondary-button" onClick={() => { void session.current?.input('\x03').catch(() => setMessage('Terminal disconnected.')); }}
        title="Sends Ctrl+C to Claude Code">Stop</button>}
    {closed && <p role="status">{target.title} was closed. Claude Code no longer has access to it; close the tab.</p>}
    {activity && <p role="status" className="agent-activity">{activity}…</p>}
    {view && <ProposalReview view={view} onDecide={decide} onDismiss={dismiss} />}
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
  </section>;
}
