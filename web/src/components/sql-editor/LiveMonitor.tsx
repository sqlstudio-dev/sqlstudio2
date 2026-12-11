import { Fragment, useEffect, useReducer, useState } from 'react';
import { sqlApi, type AdministrationMetric, type AdministrationPage } from '../../api/sqlApi';
import { AdministrationIcon } from './AdministrationIcon';
import { appendFrame, frameOf, groupMetrics, metricKey, seriesFor, type LiveHistory } from './liveMetrics';
import { pollWhileVisible, type MonitorHistory } from './monitorHistory';
import { Trend } from './PerformanceDashboard';

const tones = ['cyan', 'violet', 'blue', 'green', 'amber', 'rose', 'orange'];
/** A second reading soon after the first gives rates a baseline; then the shared two-second cadence. */
const WARM_UP_MS = 500, INTERVAL_MS = 2000, RETRY_MS = 5000;

interface MonitorState extends LiveHistory { busy: boolean; error: string }
type MonitorAction =
  | { type: 'reading' }
  | { type: 'sampled'; history: LiveHistory }
  | { type: 'failed'; message: string };

function monitorReducer(state: MonitorState, action: MonitorAction): MonitorState {
  switch (action.type) {
    case 'reading': return state.busy ? state : { ...state, busy: true };
    case 'sampled': return { ...action.history, busy: false, error: '' };
    case 'failed': return { ...state, busy: false, error: action.message };
  }
}

function MetricValue({ metric }: { metric: AdministrationMetric }) {
  if (metric.value === null) return <>{metric.restriction || 'Unavailable'}</>;
  return <>{[typeof metric.value === 'number' ? metric.value.toLocaleString() : metric.value, metric.unit].filter((part) => part !== '').join(' ')}</>;
}

/**
 * A provider-defined live page: text figures, gauges charted as read, counters charted as per-second rates and interval
 * ratios. Samples while the page is visible; readings stay with the session, so reopening shows the recent history.
 */
export function LiveMonitor({ session, page, history }: { session: string; page: AdministrationPage; history?: MonitorHistory }) {
  const [localHistory] = useState<MonitorHistory>(() => ({ status: [], dashboard: [] }));
  const archive = history ?? localHistory;
  const [state, dispatch] = useReducer(monitorReducer, undefined,
    () => ({ frames: [], metrics: [], ...archive.live?.[page.id], busy: true, error: '' }));
  const [attempt, retry] = useState(0);

  useEffect(() => pollWhileVisible(async (signal) => {
    dispatch({ type: 'reading' });
    try {
      const sample = await sqlApi.administrationPage(session, page.id, signal);
      if (signal.aborted) return;
      if (!('metrics' in sample)) throw new Error('This page did not return live metrics.');
      const previous = archive.live?.[page.id];
      const next: LiveHistory = { frames: appendFrame(previous?.frames ?? [], frameOf(sample.sampledAt, sample.metrics)), metrics: sample.metrics };
      archive.live = { ...archive.live, [page.id]: next };
      dispatch({ type: 'sampled', history: next });
      return next.frames.length === 1 ? WARM_UP_MS : INTERVAL_MS;
    } catch (error) {
      if (signal.aborted) return;
      dispatch({ type: 'failed', message: error instanceof Error ? error.message : 'Read failed.' });
      return RETRY_MS;
    }
  }), [session, page.id, archive, attempt]);

  const { frames, metrics, busy, error } = state;
  const current = frames.at(-1);
  let tone = 0;
  return <>
    <header className="admin-heading"><h1><AdministrationIcon page={page.id} /> {page.label}</h1>
      <button type="button" disabled={busy} onClick={() => retry((n) => n + 1)}>Refresh</button></header>
    {error && <p role="alert">{error}</p>}
    {current ? <>
      <p className="sample-time">Sampled {new Date(current.time).toLocaleTimeString()} · Every 2 seconds while visible · Rates are per second between samples</p>
      <div className="perf-dashboard live-dashboard">
        {groupMetrics(metrics).map(([group, items]) => {
          const text = items.filter((metric) => !seriesFor(metric));
          return <section className="perf-column" key={group} aria-label={group}><h2>{group}</h2>
            {!!text.length && <dl className="administration-details">{text.map((metric) => <Fragment key={metricKey(metric)}>
              <dt>{metric.label}</dt><dd><MetricValue metric={metric} />{metric.scope && <small className="metric-scope">{metric.scope}</small>}</dd>
            </Fragment>)}</dl>}
            {items.map((metric) => {
              const series = seriesFor(metric);
              if (!series) return null;
              const note = metric.scope && <small className="metric-scope">{metric.scope}</small>;
              // A ratio has no value of its own; any series with a restriction and no reading explains why instead of charting.
              if (metric.value === null && metric.restriction) {
                return <figure className="perf-trend live-unavailable" key={metricKey(metric)}>
                  <figcaption>{metric.label}</figcaption><p>{metric.restriction}</p>{note}</figure>;
              }
              return <div className="live-series" key={metricKey(metric)}>
                <Trend title={metric.label} traces={[{ metric: series, label: metric.label, tone: tones[tone++ % tones.length] }]} frames={frames} />
                {note}</div>;
            })}
          </section>;
        })}
      </div>
    </> : busy ? <p role="status">Reading live metrics…</p> : null}
  </>;
}
