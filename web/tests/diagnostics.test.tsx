import { afterEach, expect, it, vi } from 'vitest';
import { diagnosticHeaders, record } from '../src/logging/diagnostics';
import { fireEvent, render, screen } from '@testing-library/react';
import { SettingsDialog } from '../src/components/settings/SettingsDialog';

afterEach(() => vi.unstubAllGlobals());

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

it('opens the native diagnostics window only on a desktop host that supports it', () => {
  const postMessage = vi.fn();
  vi.stubGlobal('chrome', { webview: { postMessage } });
  const view = render(<SettingsDialog onClose={vi.fn()} />);
  expect(screen.queryByRole('button', { name: /Diagnostics/ })).toBeNull();
  vi.stubGlobal('sqlStudioLogInstance', 'b'.repeat(32));
  view.rerender(<SettingsDialog onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: /Diagnostics/ }));
  expect(postMessage).toHaveBeenCalledWith('endless.host:diagnostics');
  view.unmount();
});
