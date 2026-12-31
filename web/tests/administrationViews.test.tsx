import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PerformanceSetup } from '../src/components/sql-editor/PerformanceSetup';
import { ServerVariables } from '../src/components/sql-editor/ServerVariables';
import { DataExport } from '../src/components/sql-editor/DataExport';
import { DataRestore } from '../src/components/sql-editor/DataRestore';
import { AdministrationContent } from '../src/components/sql-editor/Administration';
import { ServerMonitor } from '../src/components/sql-editor/ServerMonitor';
import type { MonitorHistory } from '../src/components/sql-editor/monitorHistory';
import { sqlApi } from '../src/api/sqlApi';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('automatically warms up server rates and shows the previous readings on reopen', async () => {
  const history: MonitorHistory = { status: [], dashboard: [] };
  const api = vi.spyOn(sqlApi, 'administrationPage');
  for (const [ms, bytes] of [[0, 100], [500, 140]]) {
    api.mockResolvedValueOnce({ sampledAt: new Date(ms).toISOString(),
      metrics: [{ label: 'Incoming bytes', value: bytes, restriction: '', unit: 'bytes' }] });
  }
  const first = render(<ServerMonitor session="s" dashboard={false} history={history} />);
  expect(await screen.findByText('80 B/s', {}, { timeout: 2000 })).toBeTruthy();
  first.unmount();
  api.mockImplementation(() => new Promise(() => {}));
  render(<ServerMonitor session="s" dashboard={false} history={history} />);
  expect(screen.getByText('80 B/s')).toBeTruthy();
});

it('resumes restore progress when the panel reopens', async () => {
  sessionStorage.setItem('mysql-restore/test', 'job1');
  vi.spyOn(sqlApi, 'restoreStatus').mockResolvedValue({ id:'job1', status:'completed', progress:{ completed:2, total:2, current:null } });
  render(<DataRestore session="test" table={{ columns:['Schema'], rows:[['shop']], scope:'', truncated:false }} />);
  await screen.findByText('2 of 2 files completed');
  fireEvent.click(screen.getByRole('button', { name:'New restore' }));
  expect(sessionStorage.getItem('mysql-restore/test')).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name:'Start restore' }).disabled).toBe(true);
});

it('keeps global status and session configuration distinct', () => {
  render(<ServerVariables refresh={() => {}} table={{ columns: [], truncated: false, scope: '', rows: [
    ['GLOBAL', 'STATUS', 'Com_select', '54'], ['SESSION', 'VARIABLES', 'autocommit', 'ON'],
  ] }} />);
  expect(screen.getByText('Com_select')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'System Variables' }));
  fireEvent.change(screen.getByLabelText('Variable scope'), { target: { value: 'SESSION' } });
  expect(screen.getByText('autocommit')).toBeTruthy();
  expect(screen.queryByText('Com_select')).toBeNull();
});

it('requires confirmation before changing instrumentation', async () => {
  const configure = vi.spyOn(sqlApi, 'configureInstrumentation').mockResolvedValue({ applied: true });
  const refresh = vi.fn();
  render(<PerformanceSetup session="s" name="Local MySQL" refresh={refresh} table={{ columns: ['Type','Name','Enabled'],
    truncated: false, scope: 'Enabled on this server', rows: [['Consumer','events_statements_current','YES']] }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Disabled' }));
  expect(configure).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(configure).toHaveBeenCalledWith('s', 'disable');
});

it('exports the selected objects and reports a missing dump client', async () => {
  const run = vi.spyOn(sqlApi, 'exportData').mockRejectedValue(new Error('Install the mysqldump client.'));
  render(<DataExport session="s" refresh={() => {}} table={{ columns: [], truncated: false, scope: '', rows: [['shop','orders','BASE TABLE']] }} />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'orders' }));
  fireEvent.click(screen.getByRole('button', { name: 'Start Export' }));
  expect(await screen.findByText('Install the mysqldump client.')).toBeTruthy();
  expect(run).toHaveBeenCalledWith('s', expect.objectContaining({ objects:['orders'], schema_name:'shop', format:'sql' }), expect.anything());
});

it('derives network rates from successive server samples', async () => {
  const api = vi.spyOn(sqlApi, 'administrationPage');
  for (const [time, bytes] of [[0, 100], [5, 400]]) {
    api.mockResolvedValueOnce({ sampledAt: new Date(time * 1000).toISOString(),
      metrics: [{ label: 'Incoming bytes', value: bytes, restriction: '', unit: 'bytes' }] });
  }
  render(<ServerMonitor session="s" dashboard />);
  await screen.findByText('Network Status');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText('60 B/s')).toBeTruthy();
});

it('shows sampled cache and buffer gauges, connection capacity and switchable SQL traces', async () => {
  vi.spyOn(sqlApi, 'administrationPage').mockResolvedValue({ sampledAt: new Date().toISOString(),
    metrics: Object.entries({ 'Table cache hits': 86, 'Table cache misses': 14, 'Buffer pool pages': 100,
      'Free buffer pages': 87, 'Connected threads': 9, 'Connection limit': 100 }).map(([label, value]) => ({ label, value, unit: '', restriction: '' })) });
  render(<ServerMonitor session="s" dashboard />);
  expect(await screen.findByText('86.0%')).toBeTruthy();
  expect(screen.getByText('13.0%')).toBeTruthy();
  expect(screen.getByText('9 / 100')).toBeTruthy();
  const toggle = screen.getByRole('button', { name: 'SELECT series' });
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
});

it('steps through visible connections and hides details when the selection is filtered out', async () => {
  vi.spyOn(sqlApi, 'administrationPage').mockResolvedValue({ sampledAt: '2026-01-01T00:00:00Z',
    table: { columns: ['ID', 'User'], rows: [[12, 'writer'], [34, 'reader']], truncated: false, scope: '' } });
  render(<AdministrationContent session="s" page={{ id: 'client-connections', label: 'Client Connections', kind: 'table', group: 'Management' }} />);
  fireEvent.click(await screen.findByRole('button', { name: '12' }));
  expect(screen.getByText('ID 12')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Next connection' }));
  expect(screen.getByText('ID 34')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'writer' } });
  expect(screen.getByText('No connection selected')).toBeTruthy();
  expect(screen.queryByText('reader')).toBeNull();
});

it('ranks statements and switches to percentiles weighted by statement count', async () => {
  const sampledAt = '2026-01-01T00:00:00Z';
  vi.spyOn(sqlApi, 'administrationPage')
    .mockResolvedValueOnce({ sampledAt, table: { columns: ['Schema', 'Statement pattern', 'Executions'],
      rows: [['app', 'SELECT ?', '2'], ['app', 'UPDATE t', '10']], truncated: false, scope: '' } })
    .mockResolvedValueOnce({ sampledAt, table: { columns: ['Bucket end (ps)', 'Statements'],
      rows: [['100000000', '98'], ['1000000000', '2']], truncated: false, scope: '' } });
  render(<AdministrationContent session="s" page={{ id: 'performance-reports', label: 'Performance Reports', kind: 'table',
    group: 'Performance', views: [['performance-reports', 'Statement latency'], ['statement-histogram', 'Statement Histogram']] }} />);
  fireEvent.change(await screen.findByLabelText('Rank statements'), { target: { value: 'Executions' } });
  expect(screen.getAllByRole('row')[1].textContent).toContain('UPDATE t');
  fireEvent.click(screen.getByText('UPDATE t'));
  expect(screen.getByText('Selected Statement Details')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Performance Reports view'), { target: { value: 'statement-histogram' } });
  expect((await screen.findByText('p95')).textContent).toContain('100 µs');
  expect(screen.getByText('p99').textContent).toContain('1 ms');
  expect(screen.queryByText('Selected Statement Details')).toBeNull();
});

it('formats thread memory in binary units and totals only matching threads', async () => {
  vi.spyOn(sqlApi, 'administrationPage').mockResolvedValue({ sampledAt: '2026-01-01T00:00:00Z',
    table: { columns: ['Thread ID', 'Current count', 'Current bytes', 'Total allocated bytes'],
      rows: [['37', '1', '1024', '4096'], ['58', '2', '2048', '8192']], truncated: false, scope: '' } });
  render(<AdministrationContent session="s" page={{ id: 'performance-reports', label: 'Performance Reports',
    kind: 'table', group: 'Performance', views: [['thread-memory', 'Memory']] }} />);
  expect((await screen.findByText('Current memory in sample')).textContent).toContain('3 KiB');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '58' } });
  expect(screen.getByText('Current memory in sample').textContent).toContain('2 KiB');
  expect(screen.queryByText('4 KiB')).toBeNull();
});
