import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { sqlApi, type KeyReference } from '../src/api/sqlApi';
import { DISPLAY_LIMIT, formatTtl, initialKeyspaceState, keyspaceReducer, type KeyspaceState } from '../src/components/keyspace/keyspaceReducer';
import { databaseProblem } from '../src/models/connectionFields';
import type { ConnectionProfile, ConnectorPlugin } from '../src/models/sql';
import { toolsFor } from '../src/models/workspace';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), updateConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  administrationCatalog: vi.fn(), administrationPage: vi.fn(), createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(),
  metadata: vi.fn(), designerCapabilities: vi.fn(), scanKeys: vi.fn(), describeKey: vi.fn(),
} }));

const mysql: ConnectorPlugin = { id: 'mysql', name: 'MySQL', defaultPort: 3306, watermark: 'mysql', driver: 'PyMySQL', aliases: [], available: true,
  unavailableReason: null, sql: true };
const redis: ConnectorPlugin = { id: 'redis', name: 'Redis', defaultPort: 6379, watermark: 'redis', driver: 'redis', aliases: [], available: true,
  unavailableReason: null, sql: false, keyspace: true, sqlDialect: null, schemaBrowser: false };
const cache: ConnectionProfile = { id: 'r1', name: 'cache', type: 'redis', host: 'localhost', port: 6379, username: '', database: '3',
  default: false, lastConnected: null, options: {} };
const key = (name: string): KeyReference => ({ id: btoa(name), name });

afterEach(cleanup);

describe('Key browser reducer', () => {
  const scanned = (state: KeyspaceState, keys: KeyReference[], done = false, cursor = '7') =>
    keyspaceReducer(state, { type: 'batch-received', generation: state.generation, batch: { cursor: done ? '0' : cursor, done, keys } });

  it('de-duplicates keys within and across batches', () => {
    let state = keyspaceReducer(initialKeyspaceState, { type: 'scan-started', pattern: 'user:*' });
    state = scanned(state, [key('a'), key('b'), key('a')]);
    state = scanned(state, [key('b'), key('c')], true);
    expect(state.keys.map((item) => item.name)).toEqual(['a', 'b', 'c']);
    expect(state).toMatchObject({ done: true, status: 'ready', pattern: 'user:*' });
  });

  it('reports an empty batch while the scan continues', () => {
    const state = scanned(keyspaceReducer(initialKeyspaceState, { type: 'scan-started', pattern: '' }), []);
    expect(state).toMatchObject({ emptyBatch: true, done: false, cursor: '7' });
  });

  it('caps the displayed keys and stops browsing', () => {
    let state = keyspaceReducer(initialKeyspaceState, { type: 'scan-started', pattern: '' });
    state = scanned(state, Array.from({ length: DISPLAY_LIMIT + 50 }, (_, index) => key(`k${index}`)));
    expect(state.keys).toHaveLength(DISPLAY_LIMIT);
    expect(state.capped).toBe(true);
    expect(keyspaceReducer(state, { type: 'more-requested' })).toBe(state);
  });

  it('ignores answers that belong to an abandoned scan', () => {
    const first = keyspaceReducer(initialKeyspaceState, { type: 'scan-started', pattern: 'old:*' });
    const second = keyspaceReducer(first, { type: 'scan-started', pattern: 'new:*' });
    expect(keyspaceReducer(second, { type: 'batch-received', generation: first.generation, batch: { cursor: '0', done: true, keys: [key('old:1')] } })).toBe(second);
    expect(keyspaceReducer(second, { type: 'scan-failed', generation: first.generation, message: 'late' })).toBe(second);
  });

  it('formats expiry times', () => {
    expect([formatTtl(null), formatTtl(850), formatTtl(42_000), formatTtl(3_900_000 * 3)]).toEqual(['No expiry', '850 ms', '42 s', '3 h 15 min']);
  });
});

describe('Redis routing', () => {
  it('opens key-value engines in the key browser and SQL engines in SQL tools', () => {
    expect(toolsFor(redis)).toEqual(['keyspace']);
    expect(toolsFor(mysql)).toEqual(['console', 'sql-editor']);
    expect(toolsFor(undefined)).toEqual(['console', 'sql-editor']);
  });

  it('validates the logical database number like the backend', () => {
    expect(databaseProblem('redis', '')).toBeNull();
    expect(databaseProblem('redis', '15')).toBeNull();
    expect(databaseProblem('redis', 'x')).toMatch(/logical database/);
    expect(databaseProblem('redis', '70000')).toMatch(/logical database/);
    expect(databaseProblem('mysql', 'shop')).toBeNull();
  });
});

describe('Key browser workspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(sqlApi.listPlugins).mockResolvedValue([mysql, redis]);
    vi.mocked(sqlApi.listConnections).mockResolvedValue([cache]);
    vi.mocked(sqlApi.createSession).mockResolvedValue({ sessionId: 's-redis', connectionId: 'r1', name: 'cache', database: '3',
      host: 'localhost', port: 6379, username: '', type: 'redis' });
    vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
    vi.mocked(sqlApi.administrationCatalog).mockResolvedValue([
      { id: 'cache-overview', group: 'Management', kind: 'metrics', label: 'Cache Overview' },
      { id: 'dashboard', group: 'Performance', kind: 'live', label: 'Dashboard' },
    ]);
    vi.mocked(sqlApi.administrationPage).mockResolvedValue({ sampledAt: '2026-12-07T10:00:00Z', metrics: [
      { label: 'Keys', value: 7, unit: 'keys', restriction: '', id: 'db.keys', kind: 'gauge', scope: 'Logical database 3' },
    ] });
  });

  it('opens a Redis profile on its overview and browses keys without SQL calls', async () => {
    render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Workspace' })).getByRole('button', { name: 'Connections' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open cache' }));
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: /SQL Editor|Endless Console/ })).toBeNull();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Open in Key Browser' }));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    // The overview is the first page: it shows each figure's scope.
    expect(await screen.findByText('Logical database 3')).toBeTruthy();
    expect(sqlApi.administrationPage).toHaveBeenCalledWith('s-redis', 'cache-overview', expect.anything());

    vi.mocked(sqlApi.scanKeys).mockResolvedValueOnce({ cursor: '12', done: false, keys: [key('user:1'), key('user:2')] })
      .mockResolvedValueOnce({ cursor: '0', done: true, keys: [key('user:2'), key('user:3')] });
    vi.mocked(sqlApi.describeKey).mockResolvedValue({ key: key('user:3'), exists: true, type: 'hash', ttlMs: 42_000,
      sampledAt: '2026-12-07T10:00:00Z' });
    fireEvent.click(screen.getByRole('button', { name: 'Keyspace' }));
    fireEvent.change(screen.getByLabelText('Key pattern'), { target: { value: 'user:*' } });
    fireEvent.click(screen.getByRole('button', { name: 'Scan' }));
    await screen.findByRole('button', { name: 'user:2' });
    expect(sqlApi.scanKeys).toHaveBeenCalledWith('s-redis', { cursor: '0', match: 'user:*', count: 200 }, expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByText('3 keys, scan complete');
    expect(vi.mocked(sqlApi.scanKeys).mock.calls[1][1]).toEqual({ cursor: '12', match: 'user:*', count: 200 });
    fireEvent.click(screen.getByRole('button', { name: 'user:3' }));
    expect(await screen.findByText('42 s')).toBeTruthy();
    expect(screen.getByText('hash')).toBeTruthy();

    expect(sqlApi.execute).not.toHaveBeenCalled();
    expect(sqlApi.metadata).not.toHaveBeenCalled();
    expect(sqlApi.designerCapabilities).not.toHaveBeenCalled();
  });

  it('explains a key that expired before it was read', async () => {
    render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Workspace' })).getByRole('button', { name: 'Connections' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open cache' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Key Browser' }));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    vi.mocked(sqlApi.scanKeys).mockResolvedValue({ cursor: '0', done: true, keys: [key('session:9')] });
    vi.mocked(sqlApi.describeKey).mockResolvedValue({ key: key('session:9'), exists: false, type: null, ttlMs: null, sampledAt: '2026-12-07T10:00:00Z' });
    fireEvent.click(await screen.findByRole('button', { name: 'Keyspace' }));
    fireEvent.click(screen.getByRole('button', { name: 'Scan' }));
    fireEvent.click(await screen.findByRole('button', { name: 'session:9' }));
    await waitFor(() => expect(screen.getByText(/no longer exists/)).toBeTruthy());
  });
});
