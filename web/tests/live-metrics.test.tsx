import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlApi, type AdministrationMetric, type AdministrationPage } from '../src/api/sqlApi';
import { LiveMonitor } from '../src/components/sql-editor/LiveMonitor';
import { appendFrame, frameOf, groupMetrics, intervalRatio, MAX_FRAMES, seriesFor } from '../src/components/sql-editor/liveMetrics';
import type { MonitorHistory } from '../src/components/sql-editor/monitorHistory';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const metric = (over: Partial<AdministrationMetric>): AdministrationMetric => ({ label: 'x', value: null, unit: '', restriction: '', ...over });
const at = (seconds: number, values: Record<string, number | null>) =>
  frameOf(new Date(seconds * 1000).toISOString(), Object.entries(values).map(([id, value]) => metric({ id, label: id, value })));

describe('Live metric calculations', () => {
  it('charts counters as rates, gauges as read and text not at all', () => {
    const counter = seriesFor(metric({ id: 'net', unit: 'bytes', kind: 'counter' }))!;
    expect(counter.unit).toBe('B/s');
    expect(counter.read(at(2, { net: 3000 }), at(0, { net: 1000 }))).toBe(1000);
    // A counter reset (server restart, statistics reset) gives no rate for that interval.
    expect(counter.read(at(4, { net: 10 }), at(2, { net: 3000 }))).toBeNull();
    expect(seriesFor(metric({ id: 'mem', unit: 'bytes', kind: 'gauge' }))!.read(at(0, { mem: 512 }))).toBe(512);
    expect(seriesFor(metric({ kind: 'text' }))).toBeNull();
  });

  it('computes interval ratios and leaves an empty denominator unavailable', () => {
    const ratio = intervalRatio('Hit ratio', 'hits', 'misses');
    expect(ratio.read(at(2, { hits: 190, misses: 20 }), at(0, { hits: 100, misses: 10 }))).toBe(90);
    expect(ratio.read(at(2, { hits: 100, misses: 10 }), at(0, { hits: 100, misses: 10 }))).toBeNull();
    expect(ratio.read(at(2, { hits: 5, misses: 1 }), at(0, { hits: 100, misses: 10 }))).toBeNull();
    expect(ratio.read(at(0, { hits: 1, misses: 1 }))).toBeNull();
  });

  it('keeps a bounded history and restarts it after a gap', () => {
    let frames = [at(0, { a: 1 })];
    for (let second = 2; second <= 200; second += 2) frames = appendFrame(frames, at(second, { a: second }));
    expect(frames).toHaveLength(MAX_FRAMES);
    expect(appendFrame(frames, at(260, { a: 1 }))).toHaveLength(1);
    expect(appendFrame(frames, at(100, { a: 1 }))).toHaveLength(1);
  });

  it('groups metrics in provider order', () => {
    const groups = groupMetrics([metric({ label: 'a', group: 'Demand' }), metric({ label: 'b', group: 'Cache' }), metric({ label: 'c', group: 'Demand' })]);
    expect(groups.map(([group, items]) => [group, items.map((item) => item.label)])).toEqual([['Demand', ['a', 'c']], ['Cache', ['b']]]);
  });
});

describe('Live monitor page', () => {
  const page: AdministrationPage = { id: 'dashboard', label: 'Dashboard', group: 'Performance', kind: 'live' };
  const sample = (seconds: number, commands: number) => ({ sampledAt: new Date(seconds * 1000).toISOString(), metrics: [
    metric({ id: 'cmds', label: 'Commands', value: commands, unit: 'commands', kind: 'counter', group: 'Demand', scope: 'Server' }),
    metric({ id: 'hit', label: 'Hit ratio', unit: '%', kind: 'ratio', parts: ['h', 'm'], group: 'Cache', restriction: 'INFO stats is not permitted for this account' }),
    metric({ id: 'role', label: 'Role', value: 'master', group: 'Demand' }),
  ] });

  it('derives rates between samples, explains restrictions and shows history on reopen', async () => {
    const history: MonitorHistory = { status: [], dashboard: [] };
    const api = vi.spyOn(sqlApi, 'administrationPage').mockResolvedValueOnce(sample(0, 100)).mockResolvedValueOnce(sample(2, 300))
      .mockImplementation(() => new Promise(() => {}));
    const first = render(<LiveMonitor session="s" page={page} history={history} />);
    expect(await screen.findByText('100 commands/s', {}, { timeout: 2000 })).toBeTruthy();
    expect(screen.getByText('INFO stats is not permitted for this account')).toBeTruthy();
    expect(screen.getByText('master')).toBeTruthy();
    expect(screen.getAllByText('Server').length).toBeGreaterThan(0);
    expect(api).toHaveBeenCalledWith('s', 'dashboard', expect.anything());
    first.unmount();
    render(<LiveMonitor session="s" page={page} history={history} />);
    expect(screen.getByText('100 commands/s')).toBeTruthy();
  });

  it('reports a failed read and retries on refresh', async () => {
    vi.spyOn(sqlApi, 'administrationPage').mockRejectedValueOnce(new Error('Connection lost. Reconnect to view administration.'))
      .mockResolvedValueOnce(sample(0, 1)).mockImplementation(() => new Promise(() => {}));
    render(<LiveMonitor session="s" page={page} />);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Connection lost. Reconnect to view administration.');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('master')).toBeTruthy();
  });
});
