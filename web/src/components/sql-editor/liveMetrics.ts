import type { AdministrationMetric } from '../../api/sqlApi';
import { level, number, rate, type Frame, type Series } from './monitorMetrics';

/** Readings kept per live page and session: two minutes at the two-second cadence. */
export const MAX_FRAMES = 60;
/** A longer pause (hidden tab, failed reads) starts a new baseline instead of averaging across it. */
const GAP_MS = 15_000;

export interface LiveHistory {
  frames: Frame[];
  /** The latest metric definitions, so a reopened page can draw its history before the next reading. */
  metrics: AdministrationMetric[];
}

export const metricKey = (metric: AdministrationMetric): string => metric.id || metric.label;

export function frameOf(sampledAt: string, metrics: AdministrationMetric[]): Frame {
  return {
    time: Date.parse(sampledAt),
    values: new Map(metrics.map((metric) => [metricKey(metric), metric.value])),
    restrictions: new Map(metrics.filter((metric) => metric.restriction).map((metric) => [metricKey(metric), metric.restriction])),
  };
}

/**
 * Adds a reading to a page's history. History restarts after a long gap or when the server clock steps back; a
 * reconnect gets a fresh history from the workspace. Counter resets are handled per series by `rate` and `intervalRatio`.
 */
export function appendFrame(frames: readonly Frame[], next: Frame): Frame[] {
  const previous = frames.at(-1);
  const restart = previous !== undefined && (next.time <= previous.time || next.time - previous.time > GAP_MS);
  return [...(restart ? [] : frames.slice(-(MAX_FRAMES - 1))), next];
}

/** `100 · Δa / (Δa + Δb)` between two samples; unavailable before the second sample, after a counter reset and for an empty denominator. */
export function intervalRatio(label: string, a: string, b: string): Series {
  return { label, unit: '%', interval: true, read: (now, previous) => {
    if (!previous || now.time <= previous.time) return null;
    const values = [number(now, a), number(previous, a), number(now, b), number(previous, b)];
    if (values.some((value) => value === null)) return null;
    const [a1, a0, b1, b0] = values as number[];
    const da = a1 - a0, db = b1 - b0;
    if (da < 0 || db < 0 || da + db === 0) return null;
    return 100 * da / (da + db);
  } };
}

const chartUnit = (unit: string) => unit === 'bytes' ? 'B' : unit;

/** How a live metric is charted, or null for text figures. */
export function seriesFor(metric: AdministrationMetric): Series | null {
  const key = metricKey(metric);
  switch (metric.kind) {
    case 'gauge': return level(metric.label, key, chartUnit(metric.unit));
    case 'counter': return rate(metric.label, key, chartUnit(metric.unit) + '/s');
    case 'ratio': return metric.parts?.length === 2 ? intervalRatio(metric.label, metric.parts[0], metric.parts[1]) : null;
    default: return null;
  }
}

/** Metrics in their provider's order, grouped under their section headings. */
export function groupMetrics(metrics: readonly AdministrationMetric[]): [string, AdministrationMetric[]][] {
  const groups = new Map<string, AdministrationMetric[]>();
  for (const metric of metrics) {
    const group = metric.group || 'Overview';
    groups.set(group, [...(groups.get(group) ?? []), metric]);
  }
  return [...groups];
}
