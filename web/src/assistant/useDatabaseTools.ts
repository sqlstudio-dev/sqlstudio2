import { useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ConnectionsContext } from '../context/ConnectionsContext';
import type { BoundSession } from './client';
import type { AgentEvent } from './contract';
import { databaseRead, notShared } from './databaseTools';
import type { AgentTarget } from './targets';
import { callProblem, isDatabaseTool, type DatabaseTool, type JsonObject } from './tools';

interface RequestInfo { call: string; tool: DatabaseTool; statement: string }
export interface DatabaseRecord extends RequestInfo { outcome: string; failed: boolean }
interface DatabaseView extends RequestInfo { name: string; decide?: (allow: boolean) => void }
type Request = Extract<AgentEvent, { type: 'tool.request' }>;
const declined = { error: 'declined', message: 'The user declined database access for this turn.' };
const expired = { error: 'expired', message: 'The database request expired.' };
const changed = { error: 'connection_changed', message: 'The connection or its sharing permissions changed. Ask again.' };
const stopped = { error: 'cancelled', message: 'Database request cancelled.' };

function outcome(result: JsonObject): string {
  if (typeof result.message === 'string') return result.message;
  const count = Array.isArray(result.rows) ? `${result.row_count} rows` : Array.isArray(result.columns)
    ? `${result.columns.length} columns` : `${result.object_count} objects`;
  return `${count} · ${result.truncated ? 'truncated' : 'not truncated'}`;
}

const noConnection = () => null;

/** One instance per conversation. Auto applies only to proposals and never grants database access. */
export function useDatabaseTools(target: AgentTarget, record: (entry: DatabaseRecord) => void) {
  const [view, setView] = useState<DatabaseView | null>(null);
  const approved = useRef<BoundSession | null>(null);
  const refused = useRef<AbortSignal | null>(null);
  const active = useRef<{ call: string; finish: (result: JsonObject, reply?: boolean) => void } | null>(null);
  // A tab keeps its opening snapshot. Sharing may have been revoked or re-granted in the connections panel since then.
  const snapshot = useSyncExternalStore(target.binding.subscribe, target.connection ?? noConnection);
  const saved = useContext(ConnectionsContext);
  const profile = saved ? saved.state.connections.find(item => item.id === snapshot?.id) : snapshot;
  const connection = useRef(profile);
  useLayoutEffect(() => {
    const before = connection.current;
    connection.current = profile;
    if (before?.id !== profile?.id || before?.mcpId !== profile?.mcpId || before?.mcpAccess !== profile?.mcpAccess) {
      approved.current = null;
      active.current?.finish(!profile?.mcpAccess || profile.mcpAccess === 'none' ? notShared : changed);
    }
  }, [profile]);

  const cancel = useCallback((call?: string) => {
    if (!call || active.current?.call === call) active.current?.finish(call ? expired : stopped, false);
  }, []);
  useLayoutEffect(() => {
    const unsubscribe = target.binding.subscribe(() => {
      if (target.binding.revision() === null) cancel();
    });
    return () => { unsubscribe(); cancel(); };
  }, [target, cancel]);

  // A database call must never block polling. A turn ending or a provider expiry can arrive during consent or fetch.
  const start = useCallback((session: BoundSession, event: Request, signal: AbortSignal, fail: (error: unknown) => void) => {
    const { call, input, revision, tool } = event;
    if (!isDatabaseTool(tool) || !session.pending(call)) return;
    const source = connection.current;
    const statement = tool === 'run_query' ? String(input.sql) : JSON.stringify(input, null, 2);
    const info = { call, tool, statement };
    const controller = new AbortController();
    // Reserve time for the bridge to deliver the answer before Claude's 120 s MCP deadline.
    const deadline = Math.min(Date.now() + 105_000, (event.expiresAt ?? Infinity) - 10_000);
    const consentUntil = Math.min(deadline, Date.now() + 60_000);
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    const abort = () => finish(stopped, false);
    const finish = (result: JsonObject, reply = true) => {
      if (active.current?.finish !== finish) return;
      active.current = null;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      controller.abort();
      setView(null);
      if (result.error === 'not_shared') approved.current = null;
      if (running || reply || result === expired) record({ ...info, outcome: outcome(result), failed: !!result.error });
      if (reply && !signal.aborted && session.pending(call)) {
        void session.answer(call, revision, result).catch(error => {
          if (!signal.aborted && session.pending(call)) fail(error);
        });
      }
    };
    active.current = { call, finish };
    signal.addEventListener('abort', abort, { once: true });
    const issue = callProblem(target.binding.target.kind, tool, input);
    if (issue) return finish({ error: 'invalid_input', message: issue });
    if (refused.current === signal) return finish(declined);
    if (!source?.mcpAccess || source.mcpAccess === 'none') return finish(notShared);
    if (Date.now() >= deadline) return finish(expired);
    const name = source.name;
    const decide = (allow: boolean) => {
      if (active.current?.finish !== finish || running) return;
      if (signal.aborted || !session.pending(call) || target.binding.revision() === null) return abort();
      if (Date.now() >= consentUntil) return finish(expired);
      if (!allow) { refused.current = signal; return finish(declined); }
      if (target.connection?.()?.id !== source.id) return finish(changed);
      approved.current = session;
      running = true;
      setView({ ...info, name });
      clearTimeout(timer);
      timer = setTimeout(() => finish(expired), Math.min(45_000, deadline - Date.now()));
      void databaseRead(source.id, tool, input, controller.signal).then(result => finish(Date.now() >= deadline ? expired : result));
    };
    if (approved.current === session) decide(true);
    else {
      timer = setTimeout(() => finish(expired), consentUntil - Date.now());
      setView({ ...info, name, decide });
    }
  }, [record, target]);
  return { view, start, cancel };
}
