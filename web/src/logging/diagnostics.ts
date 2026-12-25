import { desktopInstance, sendLog } from '../host/bridge';

export type WebEvent = 'ReactInitialized' | 'ApplicationReady' | 'AddConnectionRequested'
  | 'ConnectionDialogOpened' | 'ConnectionCancelled' | 'ConnectionOpenRequested'
  | 'PageError' | 'PromiseRejected' | 'RenderFailed' | 'RenderRecovered' | 'EditorStorageFailed' | 'SettingsSaved'
  | 'WorkspaceClosed' | 'DocumentOpened' | 'DocumentClosed'
  | 'WorkspaceOpened' | 'WorkspaceOpenFailed';

export const apiBase = (import.meta.env.VITE_API_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '');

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
    if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
      navigator.sendBeacon(apiBase + '/api/diagnostics/events', new Blob([frame], { type: 'text/plain' }));
    }
  } catch {
    // Diagnostics are best effort, including during page teardown.
  }
}
