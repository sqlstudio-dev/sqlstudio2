import { useEffect, useReducer, useRef, useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { sqlApi, type KeyDetails } from '../../api/sqlApi';
import { useConnections } from '../../hooks/useConnections';
import { useSqlWorkspace } from '../../hooks/useWorkspaces';
import { pluginFor } from '../../reducers/connectionsReducer';
import { engineLogo } from '../connections/Watermark';
import { AdministrationContent, useAdministrationCatalog } from '../sql-editor/Administration';
import { AdministrationIcon } from '../sql-editor/AdministrationIcon';
import { monitorHistory } from '../sql-editor/monitorHistory';
import { WorkspaceToolbar } from '../workspace/WorkspaceToolbar';
import { DISPLAY_LIMIT, formatTtl, initialKeyspaceState, keyspaceReducer } from './keyspaceReducer';
import './keyspace.css';

const SCAN_COUNT = 200;
const KEYS = 'keys';

/** The key browser and the engine's administration pages, for connections that are browsed by key instead of SQL. */
export function KeyspaceWorkspace() {
  const { state } = useSqlWorkspace();
  const { state: { plugins } } = useConnections();
  const plugin = pluginFor(plugins, state.connection);
  const sessionId = state.session?.sessionId;
  const catalog = useAdministrationCatalog(sessionId);
  const pages = catalog.data ?? [];
  // Null shows the engine's first page, its overview, as soon as the catalog arrives.
  const [view, setView] = useState<string | null>(null);
  const shown = view ?? pages[0]?.id ?? KEYS;
  const page = pages.find((item) => item.id === shown);
  const connection = state.connection;

  return <div className="sql-editor-workspace keyspace-workspace">
    <aside className="editor-navigator" style={{ width: 240 }} aria-label="Key browser navigator">
      <header className="navigator-heading"><strong>Navigator</strong><span>{connection?.name}</span></header>
      <nav className="navigator-content" aria-label={`${plugin?.name ?? 'Server'} pages`}>
        <section className="administration-group">
          <h2>Data</h2>
          <button type="button" className={shown === KEYS ? 'selected' : ''} aria-current={shown === KEYS ? 'page' : undefined}
            onClick={() => setView(KEYS)}><KeyRound size={16} aria-hidden="true" /><span>Keyspace</span></button>
        </section>
        {!sessionId ? null : catalog.error ? <div role="alert" className="navigator-empty">{catalog.error} <button type="button" onClick={catalog.refresh}>Retry</button></div>
          : !catalog.data ? <p role="status" className="navigator-empty">Loading administration…</p> : null}
        {[...new Set(pages.map((item) => item.group))].map((group) => <section className="administration-group" key={group}>
          <h2>{group}</h2>
          {pages.filter((item) => item.group === group).map((item) => <button type="button" key={item.id}
            className={shown === item.id ? 'selected' : ''} aria-current={shown === item.id ? 'page' : undefined} onClick={() => setView(item.id)}>
            <AdministrationIcon page={item.id} /><span>{item.label}</span>
          </button>)}
        </section>)}
      </nav>
      <section className="navigator-information" aria-label="Connection information">
        <h2>Information</h2>
        <strong>{connection?.name}</strong>
        <span>{connection?.host}:{connection?.port} · database {connection?.database || '0'}</span>
        <span>{state.sessionStatus === 'ready' ? 'Session connected' : state.sessionStatus === 'connecting' ? 'Connecting…' : 'No connection established'}</span>
      </section>
    </aside>
    <div className="editor-work-area">
      <WorkspaceToolbar>{null}</WorkspaceToolbar>
      <main className="administration-page">
        <span className="administration-eyebrow">
          {plugin && <img className="keyspace-engine-logo" src={engineLogo(plugin.watermark)} alt="" />}
          {plugin?.name ?? 'Server'} / {connection?.name}
        </span>
        {!sessionId ? <p role="status" className="keyspace-empty">{state.sessionStatus === 'connecting' ? 'Connecting…'
          : 'Not connected. Use Reconnect in the toolbar.'}</p>
          : page ? <AdministrationContent key={sessionId + '/' + page.id} session={sessionId} page={page} name={connection?.name}
            history={state.session ? monitorHistory(state.session) : undefined} />
          : <KeyBrowser key={sessionId} session={sessionId} database={connection?.database || '0'} />}
      </main>
    </div>
  </div>;
}

function KeyBrowser({ session, database }: { session: string; database: string }) {
  const [state, dispatch] = useReducer(keyspaceReducer, initialKeyspaceState);
  const [pattern, setPattern] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const fetchBatch = (generation: number, cursor: string, match: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    sqlApi.scanKeys(session, { cursor, match: match || undefined, count: SCAN_COUNT }, controller.signal).then(
      (batch) => { if (!controller.signal.aborted) dispatch({ type: 'batch-received', generation, batch }); },
      (error: unknown) => {
        if (!controller.signal.aborted) dispatch({ type: 'scan-failed', generation, message: error instanceof Error ? error.message : 'Could not read keys.' });
      });
  };
  const scan = (event?: FormEvent) => {
    event?.preventDefault();
    dispatch({ type: 'scan-started', pattern });
    fetchBatch(state.generation + 1, '0', pattern);
  };
  const more = () => {
    dispatch({ type: 'more-requested' });
    fetchBatch(state.generation, state.cursor, state.pattern);
  };
  const scanning = state.status === 'scanning';
  const selected = state.keys.find((key) => key.id === state.selected);

  return <>
    <header className="admin-heading"><h1><KeyRound size={18} aria-hidden="true" /> Keyspace</h1></header>
    <p className="keyspace-scope">Keys of logical database {database}, read with SCAN in batches. Matching is done by the server; browsing shows at most {DISPLAY_LIMIT.toLocaleString()} keys.</p>
    <form className="admin-controls keyspace-search" onSubmit={scan}>
      <label>Key pattern<input type="search" value={pattern} placeholder="* (all keys), for example user:*" maxLength={1024}
        onChange={(event) => setPattern(event.target.value)} /></label>
      <button type="submit">Scan</button>
      <button type="button" onClick={more} disabled={state.status !== 'ready' || state.done || state.capped}>Load more</button>
    </form>
    {state.error && <p role="alert">{state.error}</p>}
    <p role="status" className="keyspace-status">{state.status === 'idle' ? 'Choose Scan to list keys.'
      : `${state.keys.length.toLocaleString()} keys${state.done ? ', scan complete' : ''}${scanning ? ', scanning…' : ''}`
        + (state.capped ? `. Showing the first ${DISPLAY_LIMIT.toLocaleString()}; narrow the pattern to see others.` : '')
        + (state.emptyBatch && !state.capped ? '. This batch had no new keys; Load more continues the scan.' : '')}</p>
    <div className="keyspace-browser">
      <ul className="keyspace-keys" aria-label="Keys">
        {state.keys.map((key) => <li key={key.id}><button type="button" aria-pressed={key.id === state.selected}
          onClick={() => dispatch({ type: 'key-selected', id: key.id })}>{key.name}</button></li>)}
      </ul>
      {selected ? <KeyPanel key={selected.id} session={session} id={selected.id} name={selected.name} />
        : <p className="keyspace-hint">Select a key to read its type and expiry.</p>}
    </div>
  </>;
}

function KeyPanel({ session, id, name }: { session: string; id: string; name: string }) {
  const [result, setResult] = useState<{ details?: KeyDetails; error?: string; revision: number }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    sqlApi.describeKey(session, id, controller.signal).then(
      (details) => { if (!controller.signal.aborted) setResult({ details, revision }); },
      (error: unknown) => { if (!controller.signal.aborted) setResult({ error: error instanceof Error ? error.message : 'Could not read the key.', revision }); });
    return () => controller.abort();
  }, [session, id, revision]);
  const current = result?.revision === revision ? result : undefined;
  return <section className="keyspace-details" aria-label="Selected key">
    <h2>{name}</h2>
    {current?.error ? <p role="alert">{current.error}</p>
      : !current?.details ? <p role="status">Reading key…</p>
      : !current.details.exists ? <p role="status">This key no longer exists. It may have expired or been deleted.</p>
      : <dl className="administration-details">
        <dt>Type</dt><dd>{current.details.type}</dd>
        <dt>Expires in</dt><dd>{formatTtl(current.details.ttlMs)}</dd>
        <dt>Read at</dt><dd><time dateTime={current.details.sampledAt}>{new Date(current.details.sampledAt).toLocaleTimeString()}</time></dd>
      </dl>}
    <button type="button" onClick={() => setRevision((n) => n + 1)} disabled={!current}>Refresh</button>
  </section>;
}
