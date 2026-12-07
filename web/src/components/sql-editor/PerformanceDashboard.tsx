import { Activity, ArrowDownLeft, ArrowUpRight, Database, Network } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { buffer, connections, incoming, number, outgoing, percent, rate, reads, selects, writes, type Frame, type Series } from './monitorMetrics';

export type Trace = { metric: Series; label: string; tone: string };
const trace = (metric: Series, label: string, tone: string): Trace => ({ metric, label, tone });
const incomingTrace = trace(incoming, 'Receiving', 'cyan'), outgoingTrace = trace(outgoing, 'Sending', 'violet');
const connected = trace(connections, 'Connected', 'blue');
const cache = percent('Table open cache', 'Table cache hits', 'Table cache misses', 'miss');
const sql = [trace(selects, 'SELECT', 'cyan'), ...([
  ['Inserts', 'INSERT', 'green'], ['Updates', 'UPDATE', 'amber'], ['Deletes', 'DELETE', 'rose'],
  ['Create table', 'CREATE TABLE', 'violet'], ['Alter table', 'ALTER TABLE', 'blue'], ['Drop table', 'DROP TABLE', 'orange'],
] as const).map(([key, label, tone]) => trace(rate(key, key, '/s'), label, tone))];
const diskRead = trace(rate('Disk bytes read', 'Disk bytes read', 'B/s'), 'Reading', 'cyan');
const diskWrite = trace(rate('Disk bytes written', 'Disk bytes written', 'B/s'), 'Writing', 'rose');
const poolRequests = [
  trace(rate('Reads', 'Buffer read requests', '/s'), 'Read requests', 'cyan'),
  trace(rate('Writes', 'Buffer write requests', '/s'), 'Write requests', 'rose'),
];
const logWrites = [
  trace(rate('Redo bytes', 'Redo log bytes', 'B/s'), 'Redo written', 'amber'),
  trace(rate('Redo writes', 'Redo writes', '/s'), 'Redo writes', 'orange'),
  trace(rate('Doublewrite', 'Doublewrite operations', '/s'), 'Doublewrite', 'violet'),
];
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
function display(value: number | null, unit: string) {
  if (value === null) return '—';
  if ((unit === 'B/s' || unit === 'B') && value >= 1024) {
    const power = Math.min(4, Math.floor(Math.log(value) / Math.log(1024)));
    return (value / 1024 ** power).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][power] + unit.slice(1);
  }
  return (value >= 10000 ? compact.format(value) : value.toLocaleString(undefined, { maximumFractionDigits: 2 })) + (unit ? ' ' + unit : '');
}

function Readout({ item, frames }: { item: Trace; frames: Frame[] }) {
  const value = item.metric.read(frames[frames.length - 1], frames.at(-2));
  const reason = value === null ? (frames.length === 1 && item.metric.interval ? 'Waiting for a second sample' : 'Counter unavailable') : undefined;
  return <div className="perf-readout" data-tone={item.tone} title={reason}><span>{item.label}</span>
    <strong aria-label={reason}>{display(value, item.metric.unit)}</strong></div>;
}

export function Trend({ title, traces, frames, direction }: { title: string; traces: Trace[]; frames: Frame[]; direction?: 'in' | 'out' }) {
  const [hidden, setHidden] = useState<string[]>([]);
  const visible = traces.filter(t => !hidden.includes(t.label));
  const points = visible.map(t => frames.map((f, i) => t.metric.read(f, frames[i - 1])));
  const peak = Math.max(1, ...points.flat().map(v => v ?? 0));
  const magnitude = 10 ** Math.floor(Math.log10(peak));
  const ceiling = Math.ceil(peak / magnitude) * magnitude;
  const end = frames[frames.length - 1].time;
  const span = Math.max(60000, end - frames[0].time);
  const x = (i: number) => 2 + 196 * (1 - (end - frames[i].time) / span);
  const y = (v: number) => 96 - 92 * v / ceiling;
  const Arrow = direction === 'in' ? ArrowDownLeft : ArrowUpRight;
  return <figure className="perf-trend"><figcaption>{title}{direction && <Arrow size={19} data-tone={traces[0].tone} />}</figcaption>
    <div className="perf-plot"><div className="perf-axis"><span>{compact.format(ceiling)}</span><span>{compact.format(ceiling / 2)}</span><span>0</span></div>
      <svg viewBox="0 0 200 100" preserveAspectRatio="none" role="img" aria-label={title + ', last ' + Math.round(span / 1000) + ' seconds'}>
        <path className="perf-grid" d="M0 4h200 M0 27h200 M0 50h200 M0 73h200 M0 96h200" />
        {points.map((values, index) => {
          let previousValid = false;
          const segments: string[] = [];
          values.forEach((v, i) => {
            if (v !== null) {
              const next = x(i) + ' ' + y(v);
              if (!previousValid || (i && frames[i].time - frames[i - 1].time > 15000)) segments.push('M' + next);
              else segments[segments.length - 1] += ' L' + next;
            }
            previousValid = v !== null;
          });
          const last = values.at(-1);
          return <g key={visible[index].label} data-tone={visible[index].tone}>
            <path className="perf-line" d={segments.join(' ')} />
            {last != null && <ellipse cx={x(values.length - 1)} cy={y(last)} rx="2" ry="2.4" fill="currentColor" />}
          </g>;
        })}
      </svg></div>
    <div className="perf-time"><span>−{Math.round(span / 1000)} s</span><span>Now</span></div>
    <div className="perf-readouts">{traces.map(t => traces.length === 1 ? <Readout key={t.label} item={t} frames={frames} />
      : <button key={t.label} type="button" className="perf-series-toggle" aria-label={t.label + ' series'} aria-pressed={!hidden.includes(t.label)}
          disabled={visible.length === 1 && visible[0].label === t.label}
          onClick={() => setHidden(old => old.includes(t.label) ? old.filter(label => label !== t.label) : [...old, t.label])}>
          <Readout item={t} frames={frames} /></button>)}</div>
  </figure>;
}

function Ring({ metric, title, caption, frames, tone }: { metric: Series; title: string; caption: string; frames: Frame[]; tone: string }) {
  const value = metric.read(frames[frames.length - 1]);
  return <figure className="perf-ring"><figcaption>{title}</figcaption><div data-tone={tone}>
    <svg viewBox="0 0 120 120" aria-hidden="true"><circle className="perf-track" cx="60" cy="60" r="48" />
      {value !== null && <circle cx="60" cy="60" r="48" pathLength="100" strokeDasharray={Math.min(100, Math.max(0, value)) + ' 100'}
        transform="rotate(-90 60 60)" />}</svg>
    <div className="perf-ring-value"><strong>{value === null ? '—' : value.toFixed(1) + '%'}</strong><small>{value === null ? 'Unavailable' : caption}</small></div>
  </div></figure>;
}

function Column({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return <section className="perf-column"><h2>{icon}{title}</h2>{children}</section>;
}

export function PerformanceDashboard({ frames }: { frames: Frame[] }) {
  const current = frames[frames.length - 1], used = number(current, 'Connected threads'), limit = number(current, 'Connection limit');
  return <div className="perf-dashboard">
    <Column title="Network Status" icon={<Network />}>
      <Trend title="Incoming bytes per second" traces={[incomingTrace]} frames={frames} direction="in" />
      <Trend title="Outgoing bytes per second" traces={[outgoingTrace]} frames={frames} direction="out" />
      <Trend title="Connections" traces={[connected]} frames={frames} />
      {limit !== null && limit > 0 && used !== null && <div className="perf-capacity"><label>Connection capacity
        <meter min={0} max={limit} value={used} /></label><strong>{used} / {limit}</strong></div>}
    </Column>
    <Column title="MySQL Status" icon={<Activity />}>
      <Ring title="Table open cache" metric={cache} caption="hit rate" tone="green" frames={frames} />
      <Trend title="SQL executed per second" traces={sql} frames={frames} />
    </Column>
    <Column title="InnoDB Status" icon={<Database />}>
      <Ring title="InnoDB buffer pool" metric={buffer} caption="in use" tone="violet" frames={frames} />
      <div className="perf-readouts">{poolRequests.map(t => <Readout key={t.label} item={t} frames={frames} />)}</div>
      <Trend title="Disk writes · bytes per second" traces={[diskWrite]} frames={frames} direction="out" />
      <div className="perf-readouts"><Readout item={trace(writes, 'Disk writes', 'rose')} frames={frames} />
        {logWrites.map(t => <Readout key={t.label} item={t} frames={frames} />)}</div>
      <Trend title="Disk reads · bytes per second" traces={[diskRead]} frames={frames} direction="in" />
      <div className="perf-readouts"><Readout item={trace(reads, 'Disk reads', 'cyan')} frames={frames} /></div>
    </Column>
  </div>;
}
