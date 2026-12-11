import type { KeyBatch, KeyReference } from '../../api/sqlApi';

/** Keys shown at once. Browsing stops here; a narrower pattern finds the rest. */
export const DISPLAY_LIMIT = 1000;

export interface KeyspaceState {
  /** The pattern of the current iteration; edits to the input apply when a new scan starts. */
  pattern: string;
  /** Identifies the current iteration so answers to an abandoned one are ignored. */
  generation: number;
  cursor: string;
  done: boolean;
  keys: KeyReference[];
  /** Ids already listed: SCAN may return a key more than once. */
  seen: ReadonlySet<string>;
  /** The display limit stopped browsing before the iteration finished. */
  capped: boolean;
  /** The last batch had no new keys although the iteration continues. */
  emptyBatch: boolean;
  status: 'idle' | 'scanning' | 'ready' | 'error';
  error: string | null;
  selected: string | null;
}

export type KeyspaceAction =
  | { type: 'scan-started'; pattern: string }
  | { type: 'more-requested' }
  | { type: 'batch-received'; generation: number; batch: KeyBatch }
  | { type: 'scan-failed'; generation: number; message: string }
  | { type: 'key-selected'; id: string | null };

export const initialKeyspaceState: KeyspaceState = {
  pattern: '', generation: 0, cursor: '0', done: false, keys: [], seen: new Set(), capped: false, emptyBatch: false,
  status: 'idle', error: null, selected: null,
};

export function keyspaceReducer(state: KeyspaceState, action: KeyspaceAction): KeyspaceState {
  switch (action.type) {
    case 'scan-started':
      return { ...initialKeyspaceState, pattern: action.pattern, generation: state.generation + 1, status: 'scanning' };
    case 'more-requested':
      return state.done || state.capped || state.status === 'scanning' ? state : { ...state, status: 'scanning', error: null };
    case 'batch-received': {
      if (action.generation !== state.generation) return state;
      const seen = new Set(state.seen);
      const added: KeyReference[] = [];
      for (const key of action.batch.keys) {
        if (state.keys.length + added.length >= DISPLAY_LIMIT) break;
        if (seen.has(key.id)) continue;
        seen.add(key.id);
        added.push(key);
      }
      return { ...state, cursor: action.batch.cursor, done: action.batch.done, keys: added.length ? [...state.keys, ...added] : state.keys, seen,
        capped: !action.batch.done && state.keys.length + added.length >= DISPLAY_LIMIT, emptyBatch: !added.length && !action.batch.done,
        status: 'ready', error: null };
    }
    case 'scan-failed':
      return action.generation !== state.generation ? state : { ...state, status: 'error', error: action.message };
    case 'key-selected':
      return state.selected === action.id ? state : { ...state, selected: action.id };
    default: return assertNever(action);
  }
}

function assertNever(action: never): never {
  throw new Error(`Unhandled action: ${JSON.stringify(action)}`);
}

/** A remaining lifetime for people: "No expiry", "850 ms", "42 s", "3 h 5 min". */
export function formatTtl(ms: number | null): string {
  if (ms === null) return 'No expiry';
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 120) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 120) return `${minutes} min ${seconds % 60} s`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
