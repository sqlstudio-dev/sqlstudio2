import { splitBatches } from '../sql/batches';
import type { SqlDialect } from '../sql/dialects';
import { parseScript } from '../sql/statements';
import { visibleText } from './visibleText';

export type ReplyBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'heading'; tag: 'h3' | 'h4' | 'h5' | 'h6'; text: string }
  | { kind: 'list'; start?: number; items: string[] }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'code'; info: string; text: string };

const sqlLanguages = new Set([
  'sql', 'mysql', 'mariadb', 'postgres', 'postgresql', 'pgsql', 'psql', 'sqlite', 'sqlite3', 'duckdb',
  'tsql', 't-sql', 'mssql', 'sqlserver', 'oracle', 'plsql', 'plpgsql', 'influxsql', 'questdb', 'clickhouse',
]);
export const isSqlFence = (info: string) => sqlLanguages.has(info.split(/[ \t]/, 1)[0].toLowerCase());

// String.trim would also remove invisible characters that must be shown for review.
function trimLayout(text: string) {
  let start = 0;
  let end = text.length;
  while (start < end && (/[ \t\n]/.test(text[start]) || text.startsWith('\r\n', start))) start++;
  while (end > start && (/[ \t\n]/.test(text[end - 1]) || text.startsWith('\r\n', end - 1))) end--;
  return text.slice(start, end);
}

function cells(line: string): string[] | null {
  if (!line.includes('|')) return null;
  const parts: string[] = [];
  let start = 0;
  // Skip escaped pipes and pipes inside inline code.
  for (const match of line.matchAll(/`[^`]+`|\\\||\|/g)) {
    if (match[0] !== '|') continue;
    parts.push(trimLayout(line.slice(start, match.index)).replaceAll('\\|', '|'));
    start = match.index + 1;
  }
  if (!start) return null;
  if (parts[0] === '') parts.shift();
  const last = trimLayout(line.slice(start));
  if (last) parts.push(last.replaceAll('\\|', '|'));
  return parts.length ? parts : null;
}

const fence = /^([ \t]*)(`{3,}|~{3,})(.*)$/s;
const listItem = /^ {0,3}([-+*]|\d{1,9}[.)])[ \t]+([^ \t].*)$/s;
const heading = /^ {0,3}(#{1,4})(?=[ \t]|$)(.*)$/s;
const headingTags = ['h3', 'h4', 'h5', 'h6'] as const;

function stripIndent(line: string, width: number) {
  let i = 0;
  while (i < width && (line[i] === ' ' || line[i] === '\t')) i++;
  return line.slice(i);
}

/** One forward pass, with one line of lookahead for a table. Keep incomplete input readable during streaming. */
export function parseReply(text: string): ReplyBlock[] {
  const raw = text.split('\n');
  const lines = raw.map((line, index) => index < raw.length - 1 && line.endsWith('\r') ? line.slice(0, -1) : line);
  const blocks: ReplyBlock[] = [];
  const headingLevels: number[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', text: paragraph.join('\n') });
    paragraph = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    if (/^[ \t]*$/.test(line)) { flush(); continue; }

    const opening = fence.exec(line);
    if (opening) {
      flush();
      const [, indent, marker, info] = opening;
      const start = i;
      while (i < lines.length) {
        const closing = fence.exec(lines[i]);
        if (closing && closing[2].startsWith(marker) && !trimLayout(closing[3])) break;
        i++;
      }
      // Preserve line endings inside code, excluding the break that introduces the closing fence.
      const body = raw.slice(start, i);
      if (body.length) body[body.length - 1] = lines[i - 1];
      blocks.push({ kind: 'code', info: trimLayout(info), text: body.map(line => stripIndent(line, indent.length)).join('\n') });
      if (i < lines.length) i++;
      continue;
    }

    const header = cells(line);
    const separator = header && i < lines.length ? cells(lines[i]) : null;
    if (header && separator && header.length === separator.length && separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
      flush();
      i++;
      const rows: string[][] = [];
      while (i < lines.length && !fence.test(lines[i])) {
        const row = cells(lines[i]);
        if (row?.length !== header.length) break;
        rows.push(row);
        i++;
      }
      blocks.push({ kind: 'table', header, rows });
      continue;
    }

    const title = heading.exec(line);
    if (title) {
      flush();
      // Start alongside the panel's proposal headings, even if a reply starts at ## or skips levels.
      const level = title[1].length;
      while (headingLevels.length && headingLevels[headingLevels.length - 1] >= level) headingLevels.pop();
      const label = trimLayout(title[2].replace(/[ \t]#+[ \t]*$/, ''));
      blocks.push({ kind: 'heading', tag: headingTags[headingLevels.length], text: label });
      headingLevels.push(level);
      continue;
    }

    const item = listItem.exec(line);
    if (item) {
      flush();
      const ordered = /^\d/.test(item[1]);
      const items = [item[2]];
      while (i < lines.length) {
        const next = listItem.exec(lines[i]);
        if (!next || /^\d/.test(next[1]) !== ordered) break;
        items.push(next[2]);
        i++;
      }
      blocks.push({ kind: 'list', start: ordered ? Number.parseInt(item[1], 10) : undefined, items });
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** Use the editor's ranges, keeping semicolons and comments. Never expand GO counts or detach delimiter directives. */
export function replyStatements(sql: string, dialect: SqlDialect['id']): string[] {
  if (dialect === 'tsql') {
    const { batches, problems } = splitBatches(sql);
    if (problems.length || !batches.length || batches.some(batch => batch.repeat !== 1) || visibleText(sql) !== sql) return [sql];
    return batches.map(batch => batch.text);
  }
  // The shared semicolon splitter doesn't understand dollar-quoted bodies or PL/SQL blocks.
  if (/\$[a-zA-Z_0-9]*\$|(?:^|[\s;])delimiter[ \t]/i.test(sql) || (dialect === 'oracle' && /\b(?:begin|declare)\b/i.test(sql))) return [sql];
  const { statements, problems, delimiters } = parseScript(sql);
  if (problems.length || delimiters.length || statements.length < 2) return [sql];
  const parts: string[] = [];
  let start = 0;
  for (const statement of statements.slice(0, -1)) {
    let end = statement.to;
    while (end < sql.length && /[ \t\n]/.test(sql[end])) end++;
    if (sql[end] !== ';') return [sql];
    parts.push(trimLayout(sql.slice(start, end + 1)));
    start = end + 1;
  }
  parts.push(trimLayout(sql.slice(start)));
  return parts;
}
