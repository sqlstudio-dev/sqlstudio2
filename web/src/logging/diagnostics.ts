import { apiFetch, apiRuntime } from '../api/apiRuntime';
import { desktopInstance, sendLog } from '../host/bridge';

export type WebEvent = 'ReactInitialized' | 'ApplicationReady' | 'AddConnectionRequested'
  | 'ConnectionDialogOpened' | 'ConnectionCancelled' | 'ConnectionOpenRequested'
  | 'PageError' | 'PromiseRejected' | 'RenderFailed' | 'RenderRecovered' | 'EditorStorageFailed' | 'SettingsSaved'
  | 'WorkspaceClosed' | 'DocumentOpened' | 'DocumentClosed'
  | 'WorkspaceOpened' | 'WorkspaceOpenFailed';

export function operationId(): string {
  return crypto.randomUUID();
}

export function diagnosticHeaders(id: string): Record<string, string> {
  const instance = desktopInstance();
  return { 'X-Operation-Id': id, ...(instance && { 'X-SQLStudio-Instance': instance }) };
}

/** No free-form payloads. A failed transport must never interrupt the user's action. */
export function record(eventName: WebEvent, id?: string, durationMs?: number): void {
  try {
    const frame = JSON.stringify({ eventName, operationId: id ?? operationId(), durationMs });
    if (sendLog(frame)) return;
    const path = '/api/diagnostics/events';
    if (apiRuntime.credential) {
      void apiFetch(path, { method: 'POST', body: frame, keepalive: true, redirect: 'error' }).catch(() => undefined);
    } else if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
      navigator.sendBeacon(apiRuntime.baseUrl + path, new Blob([frame], { type: 'text/plain' }));
    }
  } catch {
    // Diagnostics are best effort, including during page teardown.
  }
}
