import { afterEach, expect, it, vi } from 'vitest';
import { diagnosticHeaders, record } from '../src/logging/diagnostics';
import { fireEvent, render, screen } from '@testing-library/react';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { DiagnosticsDialog } from '../src/components/settings/DiagnosticsDialog';
import { SettingsDialog } from '../src/components/settings/SettingsDialog';

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

it('correlates a web event with the desktop session request', () => {
  const postMessage = vi.fn();
  const id = crypto.randomUUID();
  const instance = 'a'.repeat(32);
  vi.stubGlobal('sqlStudioLogInstance', instance);
  vi.stubGlobal('chrome', { webview: { postMessage } });
  record('ConnectionOpenRequested', id);
  expect(postMessage).toHaveBeenCalledWith('endless.logging:' + JSON.stringify({
    eventName: 'ConnectionOpenRequested', operationId: id,
  }));
  expect(diagnosticHeaders(id)).toEqual({ 'X-Operation-Id': id, 'X-SQLStudio-Instance': instance });
});

it('uses a browser beacon and isolates transport failures', () => {
  const sendBeacon = vi.fn().mockImplementationOnce(() => { throw new Error('offline'); });
  vi.stubGlobal('navigator', { sendBeacon });
  expect(() => record('ConnectionDialogOpened')).not.toThrow();
  expect(sendBeacon).toHaveBeenCalledWith(expect.stringMatching(/\/api\/diagnostics\/events$/), expect.any(Blob));
});

const settings = { enabled: true, fileEnabled: true, minimumLevel: 'Information', subfolder: '', categories: {},
  maxFileSizeMB: 20, retentionDays: 14, maxDirectorySizeMB: 500 };
const entries = ['Windows', 'Python', 'Web'].map((source, i) => ({
  source, category: 'Connections', message: 'Test ' + source, level: 'Information',
  operationId: i === 2 ? 'other' : 'same', timestamp: '2026-01-03T11:00:00Z', durationMs: 12,
}));
const sample = { entries, settings, defaults: settings, categories: ['Connections'], folder: 'Logs' };

it('shows correlated events, performance and a draft of logging settings on Windows', async () => {
  const settingsView = render(<SettingsDialog onClose={vi.fn()} />);
  expect(screen.queryByRole('button', { name: /Diagnostics/ })).toBeNull();
  const channel = 'endless.diagnostics:';
  const bridge = Object.assign(new EventTarget(), { postMessage: vi.fn((message: string) => {
    const { id } = JSON.parse(message.slice(channel.length));
    bridge.dispatchEvent(new MessageEvent('message', { data: channel + JSON.stringify({ id, ...sample, dropped: 1 }) }));
  }) });
  vi.stubGlobal('chrome', { webview: bridge });
  vi.stubGlobal('sqlStudioLogInstance', 'b'.repeat(32));
  settingsView.rerender(<SettingsDialog onClose={vi.fn()} />);
  expect(screen.queryByText('Diagnostics…')).toBeNull();
  settingsView.unmount();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]')));
  const view = render(<AppProviders><App /></AppProviders>);
  fireEvent.click(screen.getByRole('menuitem', { name: 'View' }));
  fireEvent.click(screen.getByRole('menuitem', { name: /Diagnostics/ }));
  fireEvent.click(await screen.findByText('Test Windows'));
  fireEvent.click(screen.getByText('Filter by operation'));
  expect(screen.queryByText('Test Web')).toBeNull();
  expect(screen.getByText('Test Python')).toBeTruthy();
  fireEvent.click(screen.getByText('Performance'));
  expect(screen.getAllByText('12.0 ms')).toHaveLength(2);
  fireEvent.click(screen.getByText('Logging'));
  fireEvent.change(screen.getByRole('combobox', { name: 'Connections' }), { target: { value: 'Debug' } });
  fireEvent.change(screen.getByLabelText('Folder size (MB)'), { target: { value: '1' } });
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Folder size (MB)'), { target: { value: '50' } });
  fireEvent.click(screen.getByText('Apply'));
  await screen.findByText('Logging settings saved.');
  expect(JSON.parse(bridge.postMessage.mock.calls.filter(([text]) => text.startsWith(channel)).at(-1)![0].slice(channel.length))).toMatchObject({
    action: 'save', settings: { maxDirectorySizeMB: 50, categories: { Connections: 'Debug' } },
  });
  view.unmount();
});

it('uses private WebKit requests and confirms clearing logs inside React', async () => {
  const exchange = vi.fn(async (frame: string) => JSON.stringify({ id: JSON.parse(frame).id, ...sample }));
  vi.stubGlobal('endlessAssistantRequest', exchange);
  const view = render(<DiagnosticsDialog onClose={vi.fn()} />);
  fireEvent.click(await screen.findByText('Clear closed logs…'));
  expect(exchange).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Delete logs'));
  await vi.waitFor(() => expect(exchange).toHaveBeenCalledTimes(2));
  expect(JSON.parse(exchange.mock.calls[1][0])).toMatchObject({ op: 'diagnostics', args: { action: 'clear' } });
  view.unmount();
});

it('remembers local time bounds, includes the final minute and restores all time', async () => {
  const events = ['09:59:59', '10:00:00', '10:10:59.999', '10:11:00'].map((stamp, i) => ({
    ...entries[0], message: 'row-' + i, timestamp: new Date('2026-03-01T' + stamp).toISOString(),
  }));
  const exchange = vi.fn(async (frame: string) => JSON.stringify({ id: JSON.parse(frame).id, ...sample, entries: events }));
  vi.stubGlobal('endlessAssistantRequest', exchange);
  const mount = () => render(<DiagnosticsDialog onClose={vi.fn()} />);
  const view = mount();
  await screen.findByText('row-0');
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-03-01T10:00' } });
  fireEvent.change(screen.getByLabelText('Through'), { target: { value: '2026-03-01T09:00' } });
  expect(screen.getByRole('alert')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Through'), { target: { value: '2026-03-01T10:10' } });
  fireEvent.click(screen.getByText('Apply range'));
  await screen.findByText(/Filtered by local time/);
  expect(screen.queryByText('row-0')).toBeNull();
  expect(screen.queryByText('row-3')).toBeNull();
  expect(screen.getByText('row-1')).toBeTruthy();
  expect(screen.getByText('row-2')).toBeTruthy();
  view.unmount();
  const next = mount();
  await screen.findByText('row-1');
  expect(JSON.parse(exchange.mock.calls.at(-1)![0]).args).toMatchObject({ from: events[1].timestamp, until: events[3].timestamp });
  fireEvent.click(screen.getByText('All time'));
  await screen.findByText('row-3');
  next.unmount();
});

it('restores dialog size and independent table widths and resets a single column', async () => {
  vi.stubGlobal('endlessAssistantRequest', async (frame: string) => JSON.stringify({ id: JSON.parse(frame).id, ...sample }));
  const mount = () => render(<DiagnosticsDialog onClose={vi.fn()} />);
  const grip = (name: string) => screen.getByRole('separator', { name: 'Resize ' + name });
  const first = mount();
  await screen.findByText('Test Windows');
  const dialog = screen.getByRole('dialog');
  const edge = dialog.querySelector('[data-edge="se"]')!;
  drag(edge, 905 - parseFloat(dialog.style.width), 560 - parseFloat(dialog.style.height));
  const column = grip('Message');
  const original = Number(column.getAttribute('aria-valuenow'));
  Object.assign(column, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  fireEvent.pointerDown(column, { button: 0, pointerId: 1, clientX: 100 });
  fireEvent.pointerMove(column, { pointerId: 1, clientX: 180 });
  fireEvent.pointerUp(column, { pointerId: 1 });
  expect(column.getAttribute('aria-valuenow')).toBe(String(original + 80));
  fireEvent.click(screen.getByText('Performance'));
  const mean = grip('Mean');
  const previous = Number(mean.getAttribute('aria-valuenow'));
  fireEvent.keyDown(mean, { key: 'ArrowLeft' });
  first.unmount();

  const second = mount();
  await screen.findByText('Test Windows');
  expect(screen.getByRole('dialog').style.width).toBe('905px');
  expect(screen.getByRole('dialog').style.height).toBe('560px');
  expect(grip('Message').getAttribute('aria-valuenow')).toBe(String(original + 80));
  fireEvent.doubleClick(grip('Message'));
  expect(grip('Message').getAttribute('aria-valuenow')).toBe(String(original));
  fireEvent.click(screen.getByText('Performance'));
  expect(grip('Mean').getAttribute('aria-valuenow')).toBe(String(previous - 10));
  second.unmount();
});

function drag(target: Element, dx: number, dy: number) {
  Object.assign(target, { setPointerCapture: vi.fn() });
  fireEvent.pointerDown(target, { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
  fireEvent.pointerMove(target, { pointerId: 2, clientX: 100 + dx, clientY: 100 + dy });
  fireEvent.pointerUp(target, { pointerId: 2 });
}

it('moves, resizes from anchored edges, maximizes and restores without dismissing on outside clicks', async () => {
  vi.stubGlobal('endlessAssistantRequest', async (frame: string) => JSON.stringify({ id: JSON.parse(frame).id, ...sample }));
  localStorage.setItem('sqlstudio.diagnostics.size', JSON.stringify({ width: 720, height: 510, left: 40, top: 50 }));
  const close = vi.fn();
  const view = render(<><button>Workspace</button><DiagnosticsDialog onClose={close} /></>);
  await screen.findByText('Test Windows');
  const dialog = screen.getByRole('dialog');
  const header = dialog.querySelector('header')!;
  const geometry = () => ['left', 'top', 'width', 'height'].map(key => parseFloat(dialog.style.getPropertyValue(key)));
  drag(header, 30, 20);
  expect(geometry()).toEqual([70, 70, 720, 510]);
  drag(dialog.querySelector('[data-edge="se"]')!, 40, 30);
  expect(geometry()).toEqual([70, 70, 760, 540]);
  drag(dialog.querySelector('[data-edge="nw"]')!, -20, -10);
  expect(geometry()).toEqual([50, 60, 780, 550]);
  fireEvent.click(screen.getByRole('button', { name: 'Maximize' }));
  expect(geometry()).toEqual([0, 0, innerWidth, innerHeight]);
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
  expect(geometry()).toEqual([50, 60, 780, 550]);
  fireEvent.doubleClick(header);
  expect(geometry()).toEqual([0, 0, innerWidth, innerHeight]);
  fireEvent.doubleClick(header);
  const workspace = screen.getByText('Workspace');
  fireEvent.mouseDown(workspace);
  fireEvent.click(workspace);
  fireEvent.keyDown(workspace, { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
  expect(close).toHaveBeenCalledOnce();
  view.unmount();
  const next = render(<DiagnosticsDialog onClose={close} />);
  await screen.findByText('Test Windows');
  expect(screen.getByRole('dialog').style.left).toBe('50px');
  expect(screen.getByRole('dialog').style.top).toBe('60px');
  next.unmount();
});
