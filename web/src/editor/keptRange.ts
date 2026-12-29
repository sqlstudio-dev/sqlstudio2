import type { TextRange } from '../workspaces/SqlWorkspaceSession';

/**
 * Where `range` is once `from`–`to` became `length` characters: around the same text, also when it is right beside the
 * change. Null when it overlaps the change.
 */
export function keptRange(range: TextRange, from: number, to: number, length: number): TextRange | null {
  if (range.to <= from) return { from: range.from, to: range.to };
  const shift = length - (to - from);
  return range.from >= to ? { from: range.from + shift, to: range.to + shift } : null;
}
