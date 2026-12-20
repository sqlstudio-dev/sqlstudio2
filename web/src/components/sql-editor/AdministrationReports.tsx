import { Fragment, useState } from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import type { AdministrationPage, AdministrationTable } from '../../api/sqlApi';

type Row = AdministrationTable['rows'][number];

export function ConnectionSummary({ table }: { table: AdministrationTable }) {
  const count = (column: string) => {
    const index = table.columns.indexOf(column);
    return index < 0 ? null : new Set(table.rows.map(row => row[index]).filter(value => value != null && value !== '')).size;
  };
  return <div className="admin-summary">
    <div><small>{table.truncated ? 'Sampled sessions' : 'Visible sessions'}</small>{table.rows.length}</div>
    {['User', 'Database'].map(column => {
      const total = count(column);
      return total !== null && <div key={column}><small>{column}s</small>{total}</div>;
    })}
  </div>;
}

function bytes(value: number) {
  const unit = Math.min(4, Math.floor(Math.log(Math.max(1, Math.abs(value))) / Math.log(1024)));
  return (value / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit];
}

function duration(ps: number) {
  const [scale, unit] = ps >= 1e12 ? [1e12, 's'] : ps >= 1e9 ? [1e9, 'ms'] : ps >= 1e6 ? [1e6, 'µs'] : [1e3, 'ns'];
  return Number((ps / scale).toPrecision(3)) + ' ' + unit;
}

function StatementHistogram({ rows }: { rows: Row[] }) {
  const buckets = rows.map(([end, count]) => ({ end: Number(end), count: Number(count) }));
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  if (!total) return <p role="status">No recorded statements.</p>;
  function percentile(p: number) {
    let cumulative = 0;
    for (const bucket of buckets) {
      cumulative += bucket.count;
      if (cumulative >= total * p / 100) return duration(bucket.end);
    }
  }
  // Keep the native bounds for percentiles and combine adjacent buckets for display.
  const groups = [];
  let start = 0, count = 0;
  for (const bucket of buckets) {
    count += bucket.count;
    if ((start < 5e12 && bucket.end >= Math.max(1e8, start * 1.9)) || bucket === buckets.at(-1)) {
      groups.push({ start, end: bucket.end, count });
      start = bucket.end;
      count = 0;
    }
  }
  const max = Math.max(...groups.map(group => group.count));
  return <>
    <div className="report-stats">{[50, 90, 95, 99, 99.9].map(p =>
      <div key={p}>p{p}<strong>{percentile(p)}</strong></div>)}</div>
    <div className="report-bars">{groups.map(group =>
      <div key={group.end} title={((group.count / total) * 100).toFixed(2) + '% of statements'}>
        <span>{group.start ? duration(group.start) + ' – ' : '< '}{duration(group.end)}</span>
        <i><b style={{ width: group.count / max * 100 + '%' }} /></i>
        {group.count.toLocaleString()}
      </div>)}</div>
  </>;
}

interface TableProps {
  table: AdministrationTable;
  filter: string;
  page: AdministrationPage;
  view?: string;
  connections: boolean;
}

export function SampleTable({ table, filter, page, view, connections }: TableProps) {
  const [selection, select] = useState<Row>();
  const [limit, setLimit] = useState(0);
  const [sort, setSort] = useState('');
  const search = filter.trim().toLowerCase();
  const report = page.id === 'performance-reports';
  const memory = view === 'thread-memory';
  const statement = table.columns.indexOf('Statement pattern');
  const selectable = connections || report;
  const matches = table.rows.filter(row => !search || row.some(value => value != null && String(value).toLowerCase().includes(search)));
  const index = table.columns.indexOf(sort);
  if (index >= 0) matches.sort((a, b) => Number(b[index]) - Number(a[index]));
  const rows = limit ? matches.slice(0, limit) : matches;
  const selectedIndex = !selection ? -1 : rows.findIndex(row => row === selection || (connections &&
    row[0] != null && row[0] === selection[0] && (table.columns[1] !== 'Serial' || row[1] === selection[1])));
  const selected = rows[selectedIndex];
  const format = (row: Row, i: number) => memory && i >= 2 && row[i] != null ? bytes(Number(row[i])) : row[i] ?? '—';
  const details = selected && <dl className="administration-details">{table.columns.map((column, i) =>
    i !== statement && <Fragment key={column}><dt>{column}</dt><dd>{format(selected, i)}</dd></Fragment>)}</dl>;
  const scope = <p className="sample-time">{table.scope} {table.truncated && 'Showing the first ' + table.rows.length + ' rows. The filter searches this sample.'}</p>;
  if (view === 'statement-histogram') return <>{scope}
    {table.truncated ? <p role="alert">Incomplete histogram sample.</p> : rows.length ? <StatementHistogram rows={rows} /> : <p role="status">No recorded statements.</p>}</>;
  return <>
    {scope}
    {statement >= 0 && <div className="admin-controls">
      <select aria-label="Statement count" value={limit} onChange={event => setLimit(Number(event.target.value))}>
        <option value="0">All sampled statements</option>
        {[10, 20, 50, 100].map(n => <option value={n} key={n}>Top {n} statements</option>)}
      </select>
      <select aria-label="Rank statements" value={sort} onChange={event => setSort(event.target.value)}>
        <option value="">Server order</option>
        {table.columns.slice(2).map(column => <option key={column} value={column}>By {column}</option>)}
      </select>
    </div>}
    {memory && !!rows.length && <div className="report-stats">
      <div>Current memory in sample<strong>{bytes(rows.reduce((sum, row) => sum + Number(row[2]), 0))}</strong></div>
      <div>Threads shown<strong>{rows.length}</strong></div>
    </div>}
    <div className={connections ? 'connection-layout' : 'sample-layout'}>
      <div className="admin-table-frame">
        <table className="administration-table" aria-label={page.label}>
          <thead><tr>{table.columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
          <tbody>{rows.map((row, i) => <tr key={i} className={selected === row ? 'active-row' : undefined}
            onClick={selectable ? () => select(row) : undefined}>
            {row.map((cell, j) => <td key={table.columns[j]} title={cell == null ? undefined : String(cell)}>
              {selectable && j === (statement >= 0 ? statement : 0)
                ? <button className="sample-select" aria-pressed={selected === row}>{format(row, j)}</button>
                : format(row, j)}
            </td>)}
          </tr>)}</tbody>
        </table>
        {!rows.length && <p role="status">{search ? 'No matching rows.' : 'No visible rows.'}</p>}
      </div>
      {connections && <aside className="admin-card">
        <div className="connection-navigation">
          <button aria-label="Previous connection" disabled={selectedIndex <= 0} onClick={() => select(rows[selectedIndex - 1])}><ArrowLeft size={17} /></button>
          <strong>{selected ? table.columns[0] + ' ' + selected[0] : 'No connection selected'}</strong>
          <button aria-label="Next connection" disabled={selectedIndex < 0 || selectedIndex === rows.length - 1} onClick={() => select(rows[selectedIndex + 1])}><ArrowRight size={17} /></button>
        </div>
        {details ?? <p>Select a connection to show details.</p>}
      </aside>}
    </div>
    {report && selected && <section className="admin-card report-detail">
      <h2>{statement >= 0 ? 'Selected Statement Details' : 'Selected Row Details'}</h2>
      {statement >= 0 && <pre>{selected[statement]}</pre>}{details}
    </section>}
  </>;
}
