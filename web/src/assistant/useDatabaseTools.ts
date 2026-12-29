import { useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ConnectionsContext } from '../context/ConnectionsContext';
import type { BoundSession } from './client';
import type { AgentEvent } from './contract';
import { databaseRead, databaseUsed, endpointText, notShared, rejectedAsTooLarge, reopenTab, sameEndpoint } from './databaseTools';
import type { AgentTarget } from './targets';
import { callProblem, isDatabaseTool, type DatabaseTool, type JsonObject } from './tools';

interface RequestInfo { call: string; tool: DatabaseTool; statement: string; database: string | null; maxRows: number | null }
export interface DatabaseRecord extends RequestInfo { outcome: string; failed: boolean }
interface DatabaseView extends RequestInfo { name: string; endpoint: string; decide?: (allow: boolean) => void }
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
    if (before?.id !== profile?.id || before?.assistantId !== profile?.assistantId || before?.assistantAccess !== profile?.assistantAccess) {
      approved.current = null;
      active.current?.finish(!profile?.assistantAccess || profile.assistantAccess === 'none' ? notShared : changed);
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
    const statement = tool !== 'run_query' ? JSON.stringify(input, null, 2) : typeof input.sql === 'string' ? input.sql : '';
    // Captured once: what the prompt and the history show is what the request sends.
    const mysql = source?.type === 'mysql' || source?.type === 'mariadb';
    const defaultSchema = mysql && target.defaultSchema ? target.defaultSchema() : null;
    const info = { call, tool, statement, database: source && defaultSchema !== undefined ? databaseUsed(source, defaultSchema) : null,
      maxRows: typeof input.max_rows === 'number' ? input.max_rows : null };
    const outdated = () => {
      const tab = target.connection?.();
      return !!tab && !!connection.current && !sameEndpoint(tab, connection.current);
    };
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
        const answer = async () => {
          try { await session.answer(call, revision, result); }
          catch (error) {
            // The helper has the last word on size. Its refusal leaves the call open, so answer it instead of closing.
            if (!(error instanceof Error) || error.message !== 'bad_result' || signal.aborted || !session.pending(call)) throw error;
            record({ ...info, outcome: rejectedAsTooLarge.message, failed: true });
            await session.answer(call, revision, rejectedAsTooLarge);
          }
        };
        void answer().catch(error => { if (!signal.aborted && session.pending(call)) fail(error); });
      }
    };
    active.current = { call, finish };
    signal.addEventListener('abort', abort, { once: true });
    const issue = callProblem(target.binding.target.kind, tool, input);
    if (issue) return finish({ error: 'invalid_input', message: issue });
    if (refused.current === signal) return finish(declined);
    if (!source?.assistantAccess || source.assistantAccess === 'none' || !source.assistantId) return finish(notShared);
    if (outdated()) return finish(reopenTab);
    if (defaultSchema === undefined) return finish({ error: 'database_error',
      message: 'The current database is unknown. Run a plain USE name in this tab before asking again.' });
    if ((source.type === 'postgresql' || source.type === 'postgres') && !source.database.trim()) {
      return finish({ error: 'database_error', message: 'Set the database in the PostgreSQL connection before sharing it with the assistant.' });
    }
    if (Date.now() >= deadline) return finish(expired);
    const prompt = { ...info, name: source.name, endpoint: endpointText(source) };
    const scope = { id: source.id, grant: source.assistantId, defaultSchema, database: info.database };
    const decide = (allow: boolean) => {
      if (active.current?.finish !== finish || running) return;
      if (signal.aborted || !session.pending(call) || target.binding.revision() === null) return abort();
      if (Date.now() >= consentUntil) return finish(expired);
      if (!allow) { refused.current = signal; return finish(declined); }
      if (target.connection?.()?.id !== source.id) return finish(changed);
      if (outdated()) return finish(reopenTab);
      approved.current = session;
      running = true;
      setView(prompt);
      clearTimeout(timer);
      timer = setTimeout(() => finish(expired), Math.min(45_000, deadline - Date.now()));
      void databaseRead(scope, tool, input, controller.signal).then(result => finish(Date.now() >= deadline ? expired : result));
    };
    if (approved.current === session) decide(true);
    else {
      timer = setTimeout(() => finish(expired), consentUntil - Date.now());
      setView({ ...prompt, decide });
    }
  }, [record, target]);
  return { view, start, cancel };
}
