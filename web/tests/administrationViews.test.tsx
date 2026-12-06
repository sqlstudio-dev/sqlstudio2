import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PerformanceSetup } from '../src/components/sql-editor/PerformanceSetup';
import { ServerVariables } from '../src/components/sql-editor/ServerVariables';
import { DataExport } from '../src/components/sql-editor/DataExport';
import { ServerMonitor } from '../src/components/sql-editor/ServerMonitor';
import { sqlApi } from '../src/api/sqlApi';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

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
