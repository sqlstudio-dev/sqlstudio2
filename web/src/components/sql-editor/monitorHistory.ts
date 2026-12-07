import type { AdministrationSample } from '../../api/sqlApi';
import type { SqlSession } from '../../models/sql';
import type { LiveHistory } from './liveMetrics';
import type { Frame } from './monitorMetrics';

export interface MonitorHistory {
  status: Frame[];
  dashboard: Frame[];
  instrumentation?: AdministrationSample;
  /** Readings of provider-defined live pages, by page id. */
  live?: Record<string, LiveHistory>;
}

// The workspace owns the session object across tab switches. A reconnect gets a fresh history.
const sessions = new WeakMap<SqlSession, MonitorHistory>();
export function monitorHistory(session: SqlSession): MonitorHistory {
  let history = sessions.get(session);
  if (!history) {
    history = { status: [], dashboard: [] };
    sessions.set(session, history);
  }
  return history;
}

/** Read immediately, then wait for each read to finish before scheduling the next one. */
export function pollWhileVisible(read: (signal: AbortSignal) => Promise<number | undefined>) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let running = false;
  async function run() {
    clearTimeout(timer);
    if (running || controller.signal.aborted || document.hidden) return;
    running = true;
    try {
      const delay = await read(controller.signal);
      if (delay !== undefined && !controller.signal.aborted && !document.hidden) timer = setTimeout(run, delay);
    } finally { running = false; }
  }
  document.addEventListener('visibilitychange', run);
  queueMicrotask(run);
  return () => {
    controller.abort();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', run);
  };
}
