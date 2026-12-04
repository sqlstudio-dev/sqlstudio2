import type { ModelDocument, Viewport } from '../models/modeling';

const key = (model: string, diagram: string) => `endless.modeling.viewport:${model}:${diagram}`;

export function storedViewport(model: string, diagram: string): Viewport | null {
  try {
    const value = JSON.parse(localStorage.getItem(key(model, diagram)) ?? 'null') as Viewport | null;
    return value && [value.x, value.y, value.zoom].every(Number.isFinite) && value.zoom > 0 ? value : null;
  } catch { return null; }
}

export function rememberViewport(model: string, diagram: string, viewport: Viewport) {
  try { localStorage.setItem(key(model, diagram), JSON.stringify(viewport)); } catch { /* Workspace storage is optional. */ }
}

/** Snapshot camera positions on explicit save or file export. Panning alone creates no edit or undo step. */
export function withViewports(document: ModelDocument): ModelDocument {
  return { ...document, diagrams: document.diagrams.map(diagram => {
    const viewport = storedViewport(document.model.id, diagram.id);
    return viewport ? { ...diagram, viewport } : diagram;
  }) };
}
