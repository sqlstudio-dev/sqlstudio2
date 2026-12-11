import { modelsApi } from '../api/modelsApi';
import { isModelDirty, type ModelTab } from './modelingReducer';

/** Debounce each open model separately and finish earlier disk operations before saving or discarding its copy. */
export class ModelRecovery {
  private readonly watched = new Map<string, ModelTab>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(private readonly delay: number, private readonly reportError: (message: string) => void) {}

  private async sequence<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.writes.get(id) ?? Promise.resolve()).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.writes.set(id, tail);
    try { return await result; }
    finally { if (this.writes.get(id) === tail) this.writes.delete(id); }
  }

  save<T>(tab: ModelTab, operation: () => Promise<T>): Promise<T> {
    return this.sequence(tab.document.model.id, async () => {
      const saved = await operation();
      // The write cleared the recovery file. Drop work queued during the request;
      // the reducer will present any newer edits with the new file revision.
      this.cancel(tab.key);
      this.watched.delete(tab.key);
      return saved;
    });
  }

  cancel(key: string) {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
  }

  discard(id: string) {
    void this.sequence(id, () => modelsApi.discardRecovery(id)).catch(() => this.reportError('Could not discard the model recovery copy.'));
  }

  observe(tabs: ModelTab[]) {
    for (const [key] of this.watched) {
      if (!tabs.some(tab => tab.key === key)) { this.cancel(key); this.watched.delete(key); }
    }
    for (const tab of tabs) {
      const previous = this.watched.get(tab.key);
      if (previous?.document === tab.document && previous.saved === tab.saved && previous.recovery === tab.recovery) continue;
      this.watched.set(tab.key, tab);
      this.cancel(tab.key);
      if (tab.recovery) continue;
      if (!isModelDirty(tab)) {
        if (previous && previous.saved === tab.saved && isModelDirty(previous)) this.discard(tab.document.model.id);
        continue;
      }
      this.timers.set(tab.key, setTimeout(() => {
        this.timers.delete(tab.key);
        void this.sequence(tab.document.model.id, async () => {
          if (this.watched.get(tab.key)?.document === tab.document) await modelsApi.writeRecovery(tab.document);
        })
          .catch(() => this.reportError('Could not autosave ' + tab.document.model.name + '. Save the model to keep your changes.'));
      }, this.delay));
    }
  }

  stop() {
    for (const key of this.timers.keys()) this.cancel(key);
    this.watched.clear();
  }
}
