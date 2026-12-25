import { assistantClient } from '../assistant/client';
import { desktopInstance } from '../host/bridge';

export const levels = ['Trace', 'Debug', 'Information', 'Warning', 'Error', 'Critical', 'None'] as const;
export type Level = typeof levels[number];
export interface Options {
  enabled: boolean;
  fileEnabled: boolean;
  subfolder: string;
  minimumLevel: Level;
  categories: Record<string, Level>;
  maxFileSizeMB: number;
  maxDirectorySizeMB: number;
  retentionDays: number;
}
export interface Entry {
  timestamp: string;
  level: Level;
  source: string;
  category: string;
  message: string;
  operationId?: string | null;
  durationMs?: number | null;
}
export interface Cursor { file: string; offset: number }
export interface LogRange { from?: string; until?: string; cursor?: Cursor }
export interface Snapshot {
  next?: Cursor;
  entries: Entry[];
  categories: string[];
  settings: Options;
  defaults: Options;
  folder: string;
  dropped?: number;
  exported?: string;
}
export type Action = 'read' | 'open' | 'clear' | 'export' | 'save';
interface Desktop extends Window {
  chrome?: { webview?: EventTarget & { postMessage(frame: string): void } };
  webkit?: { messageHandlers?: { endlessAssistant?: unknown } };
  endlessAssistantRequest?: unknown;
}

export function hasDiagnostics(): boolean {
  const host: Desktop = window;
  return !!(desktopInstance() || host.endlessAssistantRequest || host.webkit?.messageHandlers?.endlessAssistant);
}

const channel = 'endless.diagnostics:';
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const level = (value: unknown): value is Level => levels.some(item => item === value);

function options(value: unknown): value is Options {
  return object(value) && typeof value.enabled === 'boolean' && typeof value.fileEnabled === 'boolean'
    && typeof value.subfolder === 'string' && level(value.minimumLevel) && object(value.categories)
    && Object.values(value.categories).every(level)
    && [value.maxDirectorySizeMB, value.maxFileSizeMB, value.retentionDays].every(Number.isInteger);
}

function entry(value: unknown): value is Entry {
  return object(value) && typeof value.timestamp === 'string' && Number.isFinite(Date.parse(value.timestamp))
    && level(value.level) && typeof value.source === 'string' && typeof value.category === 'string'
    && typeof value.message === 'string' && (value.operationId == null || typeof value.operationId === 'string')
    && (value.durationMs == null || typeof value.durationMs === 'number');
}

function windowsRequest(id: string, frame: string): Promise<unknown> {
  const host: Desktop = window;
  const bridge = host.chrome?.webview;
  if (!bridge) throw new Error('Desktop unavailable');
  return new Promise((resolve, reject) => {
    const clean = () => { clearTimeout(timer); bridge.removeEventListener('message', receive); };
    const receive = (message: Event) => {
      const data: unknown = (message as MessageEvent).data;
      if (typeof data !== 'string' || !data.startsWith(channel)) return;
      try {
        const response: unknown = JSON.parse(data.slice(channel.length));
        if (object(response) && response.id === id) { clean(); resolve(response); }
      } catch { clean(); reject(new Error('Invalid diagnostics response')); }
    };
    const timer = setTimeout(() => { clean(); reject(new Error('Desktop timed out')); }, 120000);
    bridge.addEventListener('message', receive);
    try { bridge.postMessage(channel + frame); } catch (error) { clean(); reject(error); }
  });
}

let tail = Promise.resolve();
export function request(action: Action, settings?: Options, folder?: string, range?: LogRange): Promise<Snapshot> {
  const result = tail.then(async () => {
    const id = crypto.randomUUID();
    const args = { action, settings, folder, ...range };
    const data: unknown = desktopInstance()
      ? await windowsRequest(id, JSON.stringify({ id, ...args }))
      : JSON.parse(await assistantClient.diagnostics(JSON.stringify({ id, op: 'diagnostics', args })));
    if (!object(data) || data.id !== id || !Array.isArray(data.entries) || !options(data.settings)
      || !options(data.defaults) || !Array.isArray(data.categories) || !data.categories.every(name => typeof name === 'string')
      || typeof data.folder !== 'string') throw new Error('Invalid diagnostics reply');
    return {
      next: object(data.next) && typeof data.next.file === 'string' && typeof data.next.offset === 'number'
        ? { file: data.next.file, offset: data.next.offset } : undefined,
      entries: data.entries.filter(entry), settings: data.settings, defaults: data.defaults,
      categories: data.categories, folder: data.folder,
      dropped: typeof data.dropped === 'number' ? data.dropped : undefined,
      exported: typeof data.exported === 'string' ? data.exported : undefined,
    };
  });
  tail = result.then(() => undefined, () => undefined);
  return result;
}
