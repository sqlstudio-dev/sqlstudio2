import { Fragment, useEffect, useState } from 'react';
import { Activity, Cpu, Database, Network, Play } from 'lucide-react';
import { sqlApi } from '../../api/sqlApi';
import mysqlLogo from '../../assets/watermarks/mysql.png';

type Frame = { time: number; values: Map<string, string | number | null>; restrictions: Map<string, string> };
type Series = { label: string; unit: string; read: (now: Frame, previous?: Frame) => number | null };
function number(frame: Frame, key: string) {
  const raw = frame.values.get(key);
  return raw == null || !Number.isFinite(Number(raw)) ? null : Number(raw);
}
function level(label: string, key: string, unit = ''): Series {
  return { label, unit, read: f => number(f, key) };
}
function rate(label: string, key: string, unit: string): Series {
  return { label, unit, read: (f, p) => {
    if (!p || f.time <= p.time) return null;
    const now = number(f, key), before = number(p, key);
    return now == null || before == null || now < before ? null : (now - before) * 1000 / (f.time - p.time);
  } };
}
function percent(label: string, key: string, denominator: string, mode: 'free' | 'miss'): Series {
  return { label, unit: '%', read: f => {
    const a = number(f, key), b = number(f, denominator);
    if (a == null || b == null) return null;
    const total = mode === 'miss' ? a + b : b;
    return total > 0 ? 100 * (mode === 'miss' ? a : total - a) / total : null;
  } };
}
const incoming = rate('Incoming bytes', 'Incoming bytes', 'B/s'), outgoing = rate('Outgoing bytes', 'Outgoing bytes', 'B/s');
const connections = level('Connections', 'Connected threads');
const selects = rate('Selects', 'Selects', '/s');
const buffer = percent('InnoDB buffer usage', 'Free buffer pages', 'Buffer pool pages', 'free');
const reads = rate('InnoDB disk reads', 'Disk reads', '/s'), writes = rate('InnoDB disk writes', 'Disk writes', '/s');
const groups = [
  { title: 'Network Status', Icon: Network, series: [incoming, outgoing, connections] },
  { title: 'MySQL Status', Icon: Activity, series: [percent('Table open cache efficiency', 'Table cache hits', 'Table cache misses', 'miss'),
    selects, ...['Inserts', 'Updates', 'Deletes'].map(key => rate(key, key, '/s'))] },
  { title: 'InnoDB Status', Icon: Database, series: [buffer, rate('Redo log written', 'Redo log bytes', 'B/s'), writes, reads] },
];

function Chart({ series, frames }: { series: Series; frames: Frame[] }) {
  const values = frames.map((f, i) => series.read(f, frames[i - 1]));
  const last = values.at(-1), max = series.unit === '%' ? 100 : Math.max(1, ...values.map(v => v ?? 0));
  const x = (i: number) => 2 + i * 156 / Math.max(1, values.length - 1);
  const y = (v: number) => 37 - v / max * 34;
  const line = values.map((v, i) => v == null ? '' : (i && values[i - 1] != null ? 'L' : 'M') + x(i) + ' ' + y(v)).join(' ');
  return <figure className="admin-chart"><figcaption>{series.label}</figcaption>
    {series.unit === '%' && last != null ? <div className="admin-gauge" style={{ background: `conic-gradient(var(--st-accent) ${Math.min(100, Math.max(0,last))}%, var(--c-454545) 0)` }}>
      <strong>{last.toFixed(1)}%</strong></div> : <svg viewBox="0 0 160 40" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 10h160M0 22h160M0 37h160" className="chart-grid" />
      <path d={line} className="chart-line" />
      {last != null && <circle cx={x(values.length - 1)} cy={y(last)} r="2" fill="currentColor" />}
    </svg>}
    {(series.unit !== '%' || last == null) && <strong>{last == null ? (frames.length === 1 && series.unit.endsWith('/s') ? 'Awaiting next sample' : 'Unavailable')
      : last.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + series.unit}</strong>}
  </figure>;
}

export function ServerMonitor({ session, dashboard, name }: { session: string; dashboard: boolean; name?: string }) {
  const [frames, setFrames] = useState<Frame[]>([]), [attempt, retry] = useState(0);
  const [busy, setBusy] = useState(true), [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      if (controller.signal.aborted) return;
      setBusy(true);
      try {
        const sample = await sqlApi.administrationPage(session, dashboard ? 'dashboard' : 'server-status', controller.signal);
        if (controller.signal.aborted || !('metrics' in sample)) return;
        const next: Frame = { time: Date.parse(sample.sampledAt), values: new Map(sample.metrics.map(m => [m.label, m.value])),
          restrictions: new Map(sample.metrics.filter(m => m.restriction).map(m => [m.label, m.restriction])) };
        setFrames(old => {
          const previous = old.at(-1);
          const uptime = number(next, 'Uptime'), prior = previous && number(previous, 'Uptime');
          const restarted = previous && uptime != null && prior != null &&
            Math.abs((uptime - prior) - (next.time - previous.time) / 1000) > 2;
          return [...(restarted ? [] : old.slice(-39)), next];
        });
        setError('');
        if (dashboard) timer = setTimeout(read, 5000);
      } catch (e) { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Read failed.'); }
      finally { if (!controller.signal.aborted) setBusy(false); }
    }
    queueMicrotask(read);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [session, dashboard, attempt]);
  const current = frames.at(-1);
  const details = (labels: string[]) => <dl className="administration-details">{labels.map(k =>
    <Fragment key={k}><dt>{k}</dt><dd>{current?.values.get(k) ?? current?.restrictions.get(k) ?? 'Unavailable'}</dd></Fragment>)}</dl>;
  return <>
    <header className="admin-heading"><h1>{dashboard ? 'Dashboard' : 'Server Status'}</h1>
      <button disabled={busy} onClick={() => retry(n => n + 1)}>Refresh</button></header>
    {error && <p role="alert">{error}</p>}
    {current ? <>
      <p className="sample-time">Sampled {new Date(current.time).toLocaleTimeString()}{dashboard && ' · Every 5 seconds'}</p>
      {dashboard ? <div className="admin-dashboard">{groups.map(({ title, Icon, series }) =>
        <section key={title}><h2><Icon size={20} /> {title}</h2>{series.map(s => <Chart key={s.label} series={s} frames={frames} />)}</section>)}</div>
        : <div className="admin-server"><section><div className="server-identity"><img src={mysqlLogo} alt="MySQL" /><div>
          <small>Connection name</small><h2>{name || current.values.get('Hostname')}</h2>
          {details(['Hostname', 'Port', 'Socket', 'Server version', 'Edition', 'Compiled for', 'Architecture', 'Configuration files'])}
          <p>Running since {number(current, 'Uptime') != null ? new Date(current.time - Number(current.values.get('Uptime')) * 1000).toLocaleString() : 'Unavailable'}</p>
          <p>Uptime {number(current, 'Uptime')?.toLocaleString() ?? '—'} seconds</p>
        </div></div><h2>Available Server Features</h2>{details(['Performance Schema', 'Thread pool', 'TLS protocols', 'Audit log', 'Firewall', 'Windows authentication',
          'Password validation plugin', 'Semisynchronous source plugin', 'Memcached plugin', 'Binary logging', 'Event scheduler'])}
        <h2>Server Directories</h2>{details(['Base directory', 'Data directory', 'Plugins directory', 'Temporary directory'])}</section>
        <section className="server-telemetry"><div><Play size={22} /> Server status<strong>{error ? 'Refresh failed' : 'Running'}</strong></div>
          <div><Cpu size={22} /> CPU<strong>Unavailable</strong></div>
          {[connections, incoming, outgoing, percent('Key efficiency', 'Key reads', 'Key read requests', 'free'), selects, buffer, reads, writes].map(s =>
            <Chart key={s.label} series={s} frames={frames} />)}</section></div>}
    </> : busy && <p role="status">Reading server status…</p>}
  </>;
}
