import type { TextRange } from '../workspaces/SqlWorkspaceSession';

/** SQL without what formatting may change: whitespace and letter case. */
export const withoutLayout = (sql: string) => sql.replace(/\s+/g, '').toLowerCase();

const solidCount = (text: string) => text.replace(/\s+/g, '').length;
/** Where the non-whitespace character number `index`, from 0, is in `text`; its end when it has fewer. */
function solidAt(text: string, index: number): number {
  const solid = /\S/g;
  for (let count = 0; solid.exec(text); count += 1) if (count === index) return solid.lastIndex - 1;
  return text.length;
}

/**
 * Where `range` of a document is once the text `before`, which started at `offset`, was formatted as `after`: around the
 * same SQL. Positions are found by counting the characters formatting keeps, so a range never grows to other SQL. Null when
 * the texts differ in more than their layout.
 */
export function formattedRange(range: TextRange, offset: number, before: string, after: string): TextRange | null {
  if (withoutLayout(before) !== withoutLayout(after) || solidCount(before) !== solidCount(after)) return null;
  const outside = (position: number) => position <= offset ? position
    : position >= offset + before.length ? position + after.length - before.length : null;
  /** The start of the first character kept from `position` on, and the end of the last one before it. */
  const start = (position: number) => outside(position) ?? offset + solidAt(after, solidCount(before.slice(0, position - offset)));
  const end = (position: number) => {
    const fixed = outside(position);
    if (fixed !== null) return fixed;
    const count = solidCount(before.slice(0, position - offset));
    return count ? offset + solidAt(after, count - 1) + 1 : offset;
  };
  if (range.from === range.to) {
    // A caret stays with the text it touches, first the text after it.
    const caret = /\S/.test(before.charAt(range.from - offset)) ? start(range.from) : end(range.from);
    return { from: caret, to: caret };
  }
  const [from, to] = [start(range.from), end(range.to)];
  // Selected whitespace has no text of its own: it is the whitespace that is in its place now, if any.
  return { from: Math.min(from, to), to: Math.max(from, to) };
}
