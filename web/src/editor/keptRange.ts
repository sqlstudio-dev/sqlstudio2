import type { TextRange } from '../workspaces/SqlWorkspaceSession';

/**
 * Where the user's `range` is once `before`, which started at `offset`, was replaced by `after` without them being taken
 * there. Outside the replaced text, also right beside it, it stays around the same text. A range that overlaps it becomes a
 * caret at the start of the new SQL, so that Run never gets a selection the user did not make.
 */
export function keptRange({ from, to }: TextRange, offset: number, before: string, after: string): TextRange {
  const end = offset + before.length;
  const start = offset + Math.max(0, after.search(/\S/));
  // A caret at the start of the SQL stays at its start: before the new whitespace it would belong to the statement above.
  if (from === offset && to === offset && /^\S/.test(before)) return { from: start, to: start };
  if (to <= offset) return { from, to };
  if (from >= end) return { from: from + after.length - before.length, to: to + after.length - before.length };
  return { from: start, to: start };
}
