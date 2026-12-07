import { Fragment, useCallback, useEffect, useState } from 'react';
import { sqlApi, type AdministrationPage, type AdministrationTable } from '../../api/sqlApi';
import { ServerMonitor } from './ServerMonitor';
import { LiveMonitor } from './LiveMonitor';
import { ServerVariables } from './ServerVariables';
import { PerformanceSetup } from './PerformanceSetup';
import { DataExport } from './DataExport';
import { DataRestore } from './DataRestore';
import { AdministrationIcon } from './AdministrationIcon';
import { pollWhileVisible, type MonitorHistory } from './monitorHistory';
import './administration.css';

function useRead<T>(read: (signal: AbortSignal) => Promise<T> | undefined, interval?: number) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ read: typeof read; revision: number; data?: T; error?: string }>();
  useEffect(() => {
    async function load(signal: AbortSignal) {
      if (signal.aborted) return;
      try {
        const data = await read(signal);
        if (!signal.aborted && data !== undefined) setResult({ read, revision, data });
      } catch (e) {
        if (!signal.aborted) setResult({ read, revision, error: e instanceof Error ? e.message : 'Read failed.' });
      }
      return interval;
    }
    if (interval) return pollWhileVisible(load);
    const controller = new AbortController();
    queueMicrotask(() => void load(controller.signal));
    return () => controller.abort();
  }, [read, revision, interval]);
  const current = result?.read === read ? result : undefined;
  return { data: current?.data, error: current?.revision === revision ? current.error : undefined,
    loading: current?.revision !== revision, refresh: () => setRevision(n => n + 1) };
}

export function useAdministrationCatalog(session?: string) {
  return useRead(useCallback((signal: AbortSignal) => session ? sqlApi.administrationCatalog(session, signal) : undefined, [session]));
}

function SampleTable({ table, filter, page }: { table: AdministrationTable; filter: string; page: AdministrationPage }) {
  const search = filter.trim().toLowerCase();
  const rows = table.rows.filter(row => row.some(value => value != null && String(value).toLowerCase().includes(search)));
  return <>
    <p>{table.scope}</p>
    {table.truncated && <p>Showing the first {table.rows.length} rows. The filter searches this sample.</p>}
    <div className="admin-table-frame">
    <table className="administration-table" aria-label={page.label}>
      <thead><tr>{table.columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={table.columns[j]}>{cell ?? '—'}</td>)}</tr>)}</tbody>
    </table>
    </div>
    {!rows.length && <p role="status">{search ? 'No matching rows.' : 'No visible rows.'}</p>}
  </>;
}

interface PageProps { session: string; page: AdministrationPage; name?: string; source?: { schema: string; table: string }; history?: MonitorHistory }

export function AdministrationContent(props: PageProps) {
  const { session, page, name } = props;
  if (page.kind === 'server' || page.kind === 'dashboard') {
    return <ServerMonitor key={session + '/' + page.id} session={session} dashboard={page.kind === 'dashboard'} name={name} history={props.history} />;
  }
  if (page.kind === 'live') return <LiveMonitor key={session + '/' + page.id} session={session} page={page} history={props.history} />;
  return <AdministrationReader {...props} />;
}

function AdministrationReader({ session, page, name, source, history }: PageProps) {
  const [filter, setFilter] = useState('');
  const [view, setView] = useState(page.views?.[0]?.[0]);
  const instrumentation = page.kind === 'instrumentation';
  const { data: latest, error, refresh, loading } = useRead(useCallback(async (signal: AbortSignal) => {
    const sample = await (view ? sqlApi.administrationPage(session, page.id, signal, view) : sqlApi.administrationPage(session, page.id, signal));
    if (instrumentation && history && !signal.aborted) history.instrumentation = sample;
    return sample;
  }, [session, page.id, view, history, instrumentation]), instrumentation ? 5000 : undefined);
  const data = latest ?? (instrumentation ? history?.instrumentation : undefined);
  return <>
    <header className="admin-heading"><h1><AdministrationIcon page={page.id} /> {page.label}</h1>
      {(error || ['metrics', 'table'].includes(page.kind)) &&
        <button className="secondary-button" disabled={loading} onClick={refresh}>Refresh</button>}</header>
    {!!page.views?.length && <div className="admin-controls">{page.views.map(([id, label]) =>
      <button key={id} aria-pressed={view === id} onClick={() => { setView(id); setFilter(''); }}>{label}</button>)}</div>}
    {page.kind === 'table' && <label className="administration-filter">Filter rows
      <input type="search" value={filter} onChange={event => setFilter(event.target.value)} />
    </label>}
    {error ? <p role="alert">{error}</p> : data ? <>
      <p>Sampled <time dateTime={data.sampledAt}>{new Date(data.sampledAt).toLocaleString()}</time>{instrumentation && ' · Every 5 seconds'}</p>
      {'table' in data ? (page.kind === 'variables' ? <ServerVariables table={data.table} refresh={refresh} />
        : page.kind === 'restore' ? <DataRestore session={session} name={name} table={data.table} />
        : page.kind === 'export' ? <DataExport session={session} table={data.table} refresh={refresh} source={source} />
        : page.kind === 'instrumentation' ? <PerformanceSetup session={session} name={name} table={data.table} refresh={refresh} />
        : <SampleTable table={data.table} filter={filter} page={page} />) : <dl className="administration-details">{data.metrics.map(metric => <Fragment key={metric.label}>
        <dt>{metric.label}</dt><dd>{metric.value === null ? metric.restriction || 'Unavailable' : [metric.value, metric.unit].filter(v => v !== '').join(' ')}
          {metric.scope && <small className="metric-scope">{metric.scope}</small>}</dd>
      </Fragment>)}</dl>}
    </> : <p role="status">Reading server data…</p>}
  </>;
}
