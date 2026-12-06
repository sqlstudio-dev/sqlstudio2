import { Fragment, useCallback, useEffect, useState } from 'react';
import { sqlApi, type AdministrationPage, type AdministrationTable } from '../../api/sqlApi';
import { ServerMonitor } from './ServerMonitor';
import { ServerVariables } from './ServerVariables';
import { PerformanceSetup } from './PerformanceSetup';
import { DataExport } from './DataExport';
import { AdministrationIcon } from './AdministrationIcon';
import './administration.css';

function useRead<T>(read: (signal: AbortSignal) => Promise<T> | undefined) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ read: typeof read; revision: number; data?: T; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    // Strict Mode can dispose a newly mounted effect before its first request starts.
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      read(controller.signal)?.then(data => {
        if (!controller.signal.aborted) setResult({ read, revision, data });
      }, (error: Error) => {
        if (!controller.signal.aborted) setResult({ read, revision, error: error.message });
      });
    });
    return () => controller.abort();
  }, [read, revision]);
  const current = result?.read === read ? result : undefined;
  return { data: current?.data, error: current?.revision === revision ? current.error : undefined,
    loading: current?.revision !== revision, refresh: () => setRevision(n => n + 1) };
}

export function useAdministrationCatalog(session?: string) {
  return useRead(useCallback((signal: AbortSignal) => session ? sqlApi.administrationCatalog(session, signal) : undefined, [session]));
}

function SampleTable({ table, filter }: { table: AdministrationTable; filter: string }) {
  const search = filter.trim().toLowerCase();
  const rows = table.rows.filter(row => row.some(value => value != null && String(value).toLowerCase().includes(search)));
  return <>
    <p>{table.scope}</p>
    {table.truncated && <p>Showing the first {table.rows.length} rows. The filter searches this sample.</p>}
    <table className="administration-table">
      <thead><tr>{table.columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={table.columns[j]}>{cell ?? '—'}</td>)}</tr>)}</tbody>
    </table>
    {!rows.length && <p role="status">{search ? 'No matching rows.' : 'No visible rows.'}</p>}
  </>;
}

interface PageProps { session: string; page: AdministrationPage; name?: string; source?: { schema: string; table: string } }

export function AdministrationContent(props: PageProps) {
  const { session, page, name } = props;
  if (page.kind === 'server' || page.kind === 'dashboard') {
    return <ServerMonitor key={session + '/' + page.id} session={session} dashboard={page.kind === 'dashboard'} name={name} />;
  }
  return <AdministrationReader {...props} />;
}

function AdministrationReader({ session, page, name, source }: PageProps) {
  const [filter, setFilter] = useState('');
  const { data, error, refresh, loading } = useRead(useCallback((signal: AbortSignal) =>
    sqlApi.administrationPage(session, page.id, signal), [session, page.id]));
  return <>
    <header className="admin-heading"><h1><AdministrationIcon page={page.id} /> {page.label}</h1>
      {(error || ['metrics', 'table'].includes(page.kind)) &&
        <button className="secondary-button" disabled={loading} onClick={refresh}>Refresh</button>}</header>
    {page.kind === 'table' && <label className="administration-filter">Filter rows
      <input type="search" value={filter} onChange={event => setFilter(event.target.value)} />
    </label>}
    {error ? <p role="alert">{error}</p> : data ? <>
      <p>Sampled <time dateTime={data.sampledAt}>{new Date(data.sampledAt).toLocaleString()}</time></p>
      {'table' in data ? (page.kind === 'variables' ? <ServerVariables table={data.table} refresh={refresh} />
        : page.kind === 'export' ? <DataExport session={session} table={data.table} refresh={refresh} source={source} />
        : page.kind === 'instrumentation' ? <PerformanceSetup session={session} name={name} table={data.table} refresh={refresh} />
        : <SampleTable table={data.table} filter={filter} />) : <dl className="administration-details">{data.metrics.map(metric => <Fragment key={metric.label}>
        <dt>{metric.label}</dt><dd>{metric.value === null ? metric.restriction || 'Unavailable' : [metric.value, metric.unit].filter(v => v !== '').join(' ')}</dd>
      </Fragment>)}</dl>}
    </> : <p role="status">Reading server data…</p>}
  </>;
}
