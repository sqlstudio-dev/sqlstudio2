import { Fragment, useEffect, useState } from 'react';
import { Gauge, RefreshCw } from 'lucide-react';
import { sqlApi } from '../../api/sqlApi';
import mysqlLogo from '../../assets/watermarks/mysql.png';

import { PerformanceDashboard } from './PerformanceDashboard';
import { pollWhileVisible, type MonitorHistory } from './monitorHistory';
import { type Frame, type Series, number, tones, connections, incoming, outgoing, percent, selects, buffer, reads, writes } from './monitorMetrics';

function Chart({ series, frames }: { series: Series; frames: Frame[] }) {
  const values = frames.map((f, i) => series.read(f, frames[i - 1]));
  const last = values.at(-1), max = series.unit === '%' ? 100 : Math.max(1, ...values.map(v => v ?? 0));
  const x = (i: number) => 2 + i * 156 / Math.max(1, values.length - 1);
  const y = (v: number) => 37 - v / max * 34;
  const line = values.map((v, i) => v == null ? '' : (i && values[i - 1] != null ? 'L' : 'M') + x(i) + ' ' + y(v)).join(' ');
  return <figure className="admin-chart" data-tone={tones[series.label]}><figcaption>{series.label}</figcaption>
    {series.unit === '%' && last != null ? <div className="admin-gauge" style={{ background: `conic-gradient(currentColor ${Math.min(100, Math.max(0,last))}%, var(--c-454545) 0)` }}>
      <strong>{last.toFixed(1)}%</strong></div> : <svg viewBox="0 0 160 40" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 10h160M0 22h160M0 37h160" className="chart-grid" />
      <path d={line} className="chart-line" />
      {last != null && <circle cx={x(values.length - 1)} cy={y(last)} r="2" fill="currentColor" />}
    </svg>}
    {(series.unit !== '%' || last == null) && <strong>{last == null ? (frames.length === 1 && series.unit.endsWith('/s') ? 'Awaiting next sample' : 'Unavailable')
      : last.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + series.unit}</strong>}
  </figure>;
}

export function ServerMonitor({ session, dashboard, name, history }: { session: string; dashboard: boolean; name?: string; history?: MonitorHistory }) {
  const key = dashboard ? 'dashboard' : 'status';
  const [localHistory] = useState<MonitorHistory>(() => ({ status: [], dashboard: [] }));
  const archive = history ?? localHistory;
  const [frames, setFrames] = useState<Frame[]>(() => archive[key]), [attempt, retry] = useState(0);
  const [busy, setBusy] = useState(true), [error, setError] = useState('');
  useEffect(() => pollWhileVisible(async signal => {
      setBusy(true);
      try {
        const sample = await sqlApi.administrationPage(session, dashboard ? 'dashboard' : 'server-status', signal);
        if (signal.aborted || !('metrics' in sample)) return;
        const next: Frame = { time: Date.parse(sample.sampledAt), values: new Map(sample.metrics.map(m => [m.label, m.value])),
          restrictions: new Map(sample.metrics.filter(m => m.restriction).map(m => [m.label, m.restriction])) };
        const old = archive[key], previous = old.at(-1);
        const uptime = number(next, 'Uptime'), prior = previous && number(previous, 'Uptime');
        const restarted = previous && uptime != null && prior != null &&
          Math.abs((uptime - prior) - (next.time - previous.time) / 1000) > 2;
        const gap = previous && (next.time <= previous.time || next.time - previous.time > 15000);
        archive[key] = [...(restarted || gap ? [] : old.slice(-59)), next];
        setFrames(archive[key]);
        setError('');
        return archive[key].length === 1 ? 500 : 2000;
      } catch (e) {
        if (!signal.aborted) setError(e instanceof Error ? e.message : 'Read failed.');
        return 5000;
      } finally { if (!signal.aborted) setBusy(false); }
  }), [session, dashboard, attempt, archive, key]);
  const current = frames.at(-1);
  const uptime = current ? number(current, 'Uptime') : null;
  const value = (label: string) => current?.values.get(label) ?? current?.restrictions.get(label) ?? 'Unavailable';
  const card = (title: string, labels: string[]) => <section className="admin-card">
    <h2>{title}</h2><dl className="administration-details">{labels.map(label => {
      const reading = value(label);
      const state = String(reading).toUpperCase();
      const tone = ['ON', 'ACTIVE'].includes(state) ? 'on' : ['OFF', 'DISABLED'].includes(state) ? 'off'
        : state === 'NOT INSTALLED' ? 'missing' : undefined;
      return <Fragment key={label}><dt>{label}</dt><dd>{tone
        ? <span className="admin-badge" data-tone={tone}>{reading}</span> : reading}</dd></Fragment>;
    })}{title === 'General' && <>
      <dt>Connection name</dt><dd>{name || value('Hostname')}</dd>
      <dt>Running since</dt><dd>{current && uptime !== null ? new Date(current.time - uptime * 1000).toLocaleString() : 'Unavailable'}</dd>
    </>}</dl>
  </section>;
  return <>
    <header className="admin-heading">
      <h1>{dashboard ? <><Gauge /> Dashboard</> : <><img className="server-status-logo" src={mysqlLogo} alt="" /> Server Status</>}</h1>
      {!dashboard && current && <>
        <span className="admin-badge" data-tone={error ? 'off' : 'on'}>{error ? 'Refresh failed' : 'Running'}</span>
        <div className="admin-summary">
          <div><small>Host:Port</small>{value('Hostname')}:{value('Port')}</div>
          <div><small>Version</small>{value('Edition')} ({value('Server version')})</div>
          <div><small>Uptime</small>{uptime === null ? value('Uptime') :
            Math.floor(uptime / 86400) + 'd ' + Math.floor(uptime / 3600 % 24) + 'h ' + Math.floor(uptime / 60 % 60) + 'm ' + uptime % 60 + 's'}</div>
        </div>
      </>}
      <button aria-label="Refresh" title="Refresh" disabled={busy} onClick={() => retry(n => n + 1)}><RefreshCw size={17} /></button>
    </header>
    {error && <p role="alert">{error}</p>}
    {current ? <>
      <p className="sample-time">Sampled {new Date(current.time).toLocaleTimeString()} · Every 2 seconds</p>
      {dashboard ? <PerformanceDashboard frames={frames} /> : <>
        <div className="admin-server">
          {card('General', ['Hostname', 'Server ID', 'Server UUID', 'Bind address', 'Socket', 'Port', 'Compiled for', 'Architecture', 'Configuration files'])}
          {card('Status', ['Read-only', 'Super read-only', 'Offline mode', 'Doublewrite buffer', 'Binary logging', 'Event scheduler', 'Connected threads', 'Connection limit'])}
          {card('Directories and Logs', ['Base directory', 'Data directory', 'Plugins directory', 'Temporary directory', 'Error log', 'General log', 'Slow query log'])}
          {card('Server Features', ['Performance Schema', 'Thread pool', 'Audit log', 'Firewall', 'Windows authentication', 'Password validation plugin', 'Semisynchronous source plugin', 'Memcached plugin'])}
          {card('TLS and Certificates', ['TLS protocols', 'SSL CA', 'SSL certificate', 'SSL cipher'])}
        </div>
        <section className="server-telemetry" aria-label="Server telemetry">
          {[connections, incoming, outgoing, percent('Key efficiency', 'Key reads', 'Key read requests', 'free'), selects, buffer, reads, writes].map(s =>
            <Chart key={s.label} series={s} frames={frames} />)}
        </section>
      </>}
    </> : busy && <p role="status">Reading server status…</p>}
  </>;
}
