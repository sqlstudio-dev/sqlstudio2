import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { levels, request, type Action, type Entry, type Options, type Snapshot, type LogRange } from '../../logging/desktop';
import { ColumnResizer } from '../ui/ColumnResizer';
import { DiagnosticsWindow } from './DiagnosticsWindow';
import './diagnostics.css';

type Tab = 'Events' | 'Performance' | 'Logging';
const pageSize = 60;
const rangeKey = 'sqlstudio.diagnostics.range';
interface Dates { from: string; to: string }
const allTime: Dates = { from: '', to: '' };

function bounds({ from, to }: Dates): LogRange | null {
  const valid = (value: string) => !value || (/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value) && Number.isFinite(Date.parse(value)));
  if (!valid(from) || !valid(to) || (from && to && Date.parse(from) > Date.parse(to))) return null;
  return {
    from: from ? new Date(from).toISOString() : undefined,
    until: to ? new Date(Date.parse(to) + 60000).toISOString() : undefined,
  };
}

function savedDates(): Dates {
  try {
    const value = JSON.parse(localStorage.getItem(rangeKey) ?? 'null');
    if (typeof value?.from === 'string' && typeof value.to === 'string' && bounds(value)) return value;
  } catch { /* Storage may be unavailable in a private WebView. */ }
  return allTime;
}
const time = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});

function Choices({ label, values, value, change }: {
  label: string; values: string[]; value: string; change: (value: string) => void;
}) {
  return <select aria-label={label} value={value} onChange={event => change(event.target.value)}>
    <option value="">{label}</option>
    {values.map(item => <option key={item}>{item}</option>)}
  </select>;
}

function LoggingForm({ data, draft, change, save, busy }: {
  data: Snapshot; draft: Options; change: (value: Options) => void; save: () => void; busy: boolean;
}) {
  const update = (patch: Partial<Options>) => change({ ...draft, ...patch });
  const limits = [['maxFileSizeMB', 'File size (MB)', 1024], ['maxDirectorySizeMB', 'Folder size (MB)', 102400],
    ['retentionDays', 'Retention (days)', 3650]] as const;
  const names = [...new Set([...data.categories, ...Object.keys(draft.categories)])].sort();
  const invalid = draft.maxDirectorySizeMB < draft.maxFileSizeMB;
  return <form onSubmit={event => { event.preventDefault(); save(); }}>
    <fieldset disabled={busy}>
      <legend>General</legend>
      <label><input type="checkbox" checked={draft.enabled} onChange={e => update({ enabled: e.target.checked })} /> Enable logging</label>
      <label>Default minimum level<select value={draft.minimumLevel} onChange={e => update({ minimumLevel: levels[e.target.selectedIndex] })}>
        {levels.map(item => <option key={item}>{item}</option>)}
      </select></label>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>File provider · JSON Lines</legend>
      <label><input type="checkbox" checked={draft.fileEnabled} onChange={e => update({ fileEnabled: e.target.checked })} /> Write to files</label>
      <label>Subfolder under Logs<input value={draft.subfolder} pattern="[A-Za-z0-9_\x2D]*" maxLength={64} placeholder="Default"
        onChange={e => update({ subfolder: e.target.value })} /></label>
      {limits.map(([key, label, max]) => <label key={key}>{label}
        <input type="number" min={1} max={max} required value={draft[key] || ''} onChange={e => update({ [key]: Number(e.target.value) })} />
      </label>)}
      {invalid && <span role="alert">Folder size must be at least the file size.</span>}
      <small>Active folder · {data.folder}</small>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>Category minimum levels</legend>
      {names.map(name => <label key={name}>{name}
        <select value={draft.categories[name] ?? ''} onChange={e => {
          const categories = { ...draft.categories };
          if (e.target.selectedIndex === 0) delete categories[name];
          else categories[name] = levels[e.target.selectedIndex - 1];
          update({ categories });
        }}>
          <option value="">Inherit</option>
          {levels.map(item => <option key={item}>{item}</option>)}
        </select>
      </label>)}
    </fieldset>
    <div className="diag-tools">
      <button type="button" className="secondary-button" disabled={busy} onClick={() => change(data.defaults)}>Reset to defaults</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => change(data.settings)}>Undo changes</button>
      <button className="run-button" disabled={busy || invalid}>Apply</button>
    </div>
  </form>;
}

const columns = {
  events: { 'Local time': 208, Level: 112, Source: 90, Category: 168, Message: 390, Time: 88 },
  performance: { 'Timed event': 616, Count: 100, Mean: 120, P95: 110, Max: 110 },
};
const maxWidth = 2400;

function DiagnosticsTable({ name, children }: { name: keyof typeof columns; children: ReactNode }) {
  const key = 'sqlstudio.diagnostics.columns.' + name;
  const [widths, setWidths] = useState<Record<string, number>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
      return Object.fromEntries(Object.entries(columns[name]).map(([label, initial]) => {
        const width = saved?.[label];
        return [label, Number.isInteger(width) && width >= 60 && width <= maxWidth ? width : initial];
      }));
    } catch { return columns[name]; }
  });
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(widths)); } catch { /* Keep widths in memory. */ }
  }, [key, widths]);
  const resize = (label: string, value: number) => {
    const width = Math.min(maxWidth, Math.max(60, Math.round(value)));
    setWidths(current => current[label] === width ? current : { ...current, [label]: width });
  };
  return <table style={{ width: Object.values(widths).reduce((sum, width) => sum + width, 0) }}>
    <colgroup>{Object.entries(widths).map(([label, width]) => <col key={label} style={{ width }} />)}</colgroup>
    <thead><tr>{Object.entries(columns[name]).map(([label, initial]) =>
      <th key={label} scope="col">{label}
        <ColumnResizer label={label} width={widths[label]} max={maxWidth}
          onReset={() => resize(label, initial)} onResize={width => resize(label, width)} />
      </th>)}</tr></thead>
    <tbody>{children}</tbody>
  </table>;
}

function Performance({ rows }: { rows: Entry[] }) {
  const groups = new Map<string, number[]>();
  for (const row of rows) {
    if (row.durationMs == null) continue;
    const key = row.category + ' · ' + row.message;
    const values = groups.get(key) ?? [];
    values.push(row.durationMs);
    groups.set(key, values);
  }
  return <div className="diag-scroll"><DiagnosticsTable name="performance">
    {[...groups].map(([key, values]) => {
      values.sort((a, b) => a - b);
      return <tr key={key}><td>{key}</td><td>{values.length}</td>
        <td>{(values.reduce((sum, n) => sum + n, 0) / values.length).toFixed(1)} ms</td>
        <td>{values[Math.ceil(values.length * 0.95) - 1]} ms</td><td>{values.at(-1)} ms</td></tr>;
    })}
  </DiagnosticsTable>{!groups.size && <p>No timed events in this sample. Try Debug logging.</p>}</div>;
}

function Events({ rows, correlate }: { rows: Entry[]; correlate: (id: string) => void }) {
  const [offset, setOffset] = useState(0);
  const [selected, select] = useState<Entry>();
  const [copy, setCopy] = useState('Copy JSON');
  const start = offset >= rows.length ? 0 : offset;
  return <>
    <div className="diag-scroll">
      <DiagnosticsTable name="events">
        {rows.slice(start, start + pageSize).map((row, i) =>
          <tr key={row.timestamp + row.operationId + i} data-level={row.level} onClick={() => { select(row); setCopy('Copy JSON'); }}>
            <td><button type="button" title="Show details">{time.format(new Date(row.timestamp))}</button></td>
            <td><span className="diag-level">{row.level}</span></td><td>{row.source}</td><td>{row.category}</td><td>{row.message}</td>
            <td>{row.durationMs != null && row.durationMs + ' ms'}</td>
          </tr>)}
      </DiagnosticsTable>
      {!rows.length && <p>No matching events in the loaded data.</p>}
    </div>
    <div className="diag-tools">
      <button disabled={!start} onClick={() => setOffset(start - pageSize)}>Previous</button>
      {rows.length ? start + 1 : 0}–{Math.min(rows.length, start + pageSize)} of {rows.length}
      <button disabled={start + pageSize >= rows.length} onClick={() => setOffset(start + pageSize)}>Next</button>
      {selected && <>
        {selected.operationId && <button onClick={() => correlate(selected.operationId ?? '')}>Filter by operation</button>}
        <button onClick={async () => {
          try { await navigator.clipboard.writeText(JSON.stringify(selected, null, 2)); setCopy('Copied'); }
          catch { setCopy('Select and copy below'); }
        }}>{copy}</button>
        <button onClick={() => select(undefined)}>Hide details</button>
      </>}
    </div>
    {selected && <pre>{JSON.stringify(selected, null, 2)}</pre>}
  </>;
}

export function DiagnosticsDialog({ onClose }: { onClose: () => void }) {
  const [tab, show] = useState<Tab>('Events');
  const [dates, setDates] = useState<Dates>(savedDates);
  const [editing, edit] = useState(dates);
  const [data, setData] = useState<Snapshot>();
  const [draft, change] = useState<Options>();
  const [message, report] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [live, setLive] = useState(false);
  const [query, search] = useState('');
  const [level, setLevel] = useState('');
  const [category, setCategory] = useState('');
  const [source, setSource] = useState('');

  async function run(action: Action, settings?: Options, range = dates, append = false) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const result = await request(action, settings, action === 'clear' ? data?.folder : undefined,
        { ...bounds(range), cursor: append ? data?.next : undefined });
      if (range.from !== dates.from || range.to !== dates.to) {
        setDates(range);
        try { localStorage.setItem(rangeKey, JSON.stringify(range)); } catch { /* Keep it for this dialog. */ }
      }
      if (append && data?.folder === result.folder) {
        result.entries = [...data.entries, ...result.entries].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
      }
      setConfirmClear(false);
      setData(result);
      if (action === 'save') change(undefined);
      report(result.exported ?? (action === 'save' ? 'Logging settings saved.' : ''));
    } catch { report('Diagnostics request failed. Check the log folder and settings.'); }
    finally { pending.current = false; setBusy(false); }
  }
  useEffect(() => { void run('read'); }, []);
  useEffect(() => {
    if (!live || confirmClear || tab === 'Logging') return;
    const timer = setInterval(() => { if (!document.hidden) void run('read'); }, 3000);
    return () => clearInterval(timer);
  }, [live, tab, confirmClear, dates]);

  const rows = useMemo(() => {
    const term = query.trim().toLowerCase();
    const range = bounds(dates);
    const start = range?.from ? Date.parse(range.from) : -Infinity;
    const end = range?.until ? Date.parse(range.until) : Infinity;
    return data?.entries.filter(row => Date.parse(row.timestamp) >= start && Date.parse(row.timestamp) < end
      && (!level || row.level === level) && (!source || row.source === source)
      && (!category || row.category === category || row.category.startsWith(category + '.'))
      && (!term || JSON.stringify(row).toLowerCase().includes(term))) ?? [];
  }, [data, query, level, source, category, dates]);

  return <DiagnosticsWindow onClose={onClose} footer={<>
    <span role="status">{message || (data?.dropped != null ? 'Dropped events · ' + data.dropped : '')}</span>
    <button className="secondary-button" onClick={onClose}>Close</button>
  </>}>
    <div className="diag-tools">
      {(['Events', 'Performance', 'Logging'] as const).map(item =>
        <button key={item} aria-pressed={tab === item} onClick={() => { setConfirmClear(false); show(item); }}>{item}</button>)}
      <button disabled={busy || confirmClear} onClick={() => run('read')}>Refresh</button>
      {tab !== 'Logging' && <label><input type="checkbox" checked={live} onChange={e => setLive(e.target.checked)} /> Auto-refresh</label>}
    </div>
    {data && (tab === 'Logging'
      ? <LoggingForm data={data} draft={draft ?? data.settings} change={change} busy={busy} save={() => run('save', draft ?? data.settings)} />
      : <>
        <div className="diag-tools diag-range" role="group" aria-label="Local time range">
          <label>From<input type="datetime-local" value={editing.from} title="Local time, blank for the beginning"
            onChange={event => edit({ ...editing, from: event.target.value })} /></label>
          <label>Through<input type="datetime-local" value={editing.to} title="Include this local minute, blank for the latest event"
            onChange={event => edit({ ...editing, to: event.target.value })} /></label>
          <button disabled={busy || !bounds(editing)} onClick={() => run('read', undefined, editing)}>Apply range</button>
          <button disabled={busy} onClick={() => { edit(allTime); void run('read', undefined, allTime); }}>All time</button>
          {!bounds(editing) && <span role="alert">Start must be before or equal to end.</span>}
        </div>
        <div className="diag-tools">
          <input type="search" aria-label="Search events" placeholder="Search events or operation ID" value={query} onChange={e => search(e.target.value)} />
          <Choices label="All levels" values={levels.slice(0, -1)} value={level} change={setLevel} />
          <Choices label="All sources" values={[...new Set(data.entries.map(row => row.source))]} value={source} change={setSource} />
          <Choices label="All categories" values={data.categories} value={category} change={setCategory} />
        </div>
        {tab === 'Events' ? <Events key={JSON.stringify([query, level, category, source, dates])} rows={rows}
          correlate={id => { search(id); setLevel(''); setCategory(''); setSource(''); }} /> : <Performance rows={rows} />}
        <div className="diag-tools">
          <button disabled={busy} onClick={() => run('open')}>Open folder</button>
          <button disabled={busy} onClick={() => run('export')}>Export ZIP…</button>
          {confirmClear ? <>
            <span>Delete closed logs in {data.folder}?</span>
            <button disabled={busy} onClick={() => { setConfirmClear(false); void run('clear'); }}>Delete logs</button>
            <button onClick={() => setConfirmClear(false)}>Cancel</button>
          </> : <button disabled={busy} onClick={() => setConfirmClear(true)}>Clear closed logs…</button>}
          {data.next && <button disabled={busy} onClick={() => { setLive(false); void run('read', undefined, dates, true); }}>Load more</button>}
          <small>{data.entries.length} events loaded · {dates.from || dates.to ? 'Filtered by local time' : 'All time'}</small>
        </div>
      </>)}
  </DiagnosticsWindow>;
}
