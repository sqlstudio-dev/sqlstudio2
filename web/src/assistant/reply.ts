import { splitBatches } from '../sql/batches';
import type { SqlDialect } from '../sql/dialects';
import { parseScript } from '../sql/statements';
import { visibleText } from './visibleText';

export interface ReplyCode { kind: 'code'; info: string; text: string; closed: boolean; /** Its opening fence was cut off, so its language is unknown. */ cut?: true }
interface ListItem { number?: number; content: string | ReplyCode }

export type ReplyBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'heading'; tag: 'h3' | 'h4' | 'h5' | 'h6'; text: string }
  | { kind: 'list'; items: ListItem[] }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | ReplyCode;

const sqlLanguages = new Set([
  'sql', 'mysql', 'mariadb', 'postgres', 'postgresql', 'pgsql', 'psql', 'sqlite', 'sqlite3', 'duckdb',
  'tsql', 't-sql', 'mssql', 'sqlserver', 'oracle', 'plsql', 'plpgsql', 'influxsql', 'questdb', 'clickhouse',
]);
export const isSqlFence = (info: string) => sqlLanguages.has(info.split(/[ \t]/, 1)[0].toLowerCase());

const common = 'select|insert|update|delete|with|create|alter|drop|truncate|grant|revoke|explain|merge|commit|rollback';
const openingWords: Record<SqlDialect['id'], string> = {
  // Also the fallback for engines without a dialect of their own, such as PostgreSQL and SQLite.
  mysql: `${common}|show|describe|desc|use|set|call|replace|rename|analyze|optimize|start\\s+transaction|begin|values|pragma|vacuum|reindex|refresh|comment\\s+on`,
  tsql: `${common}|exec|execute|use|set|declare|begin\\s+tran(?:saction)?`,
  oracle: `${common}|call|rename|analyze|comment\\s+on`,
  influxsql: 'select|show|create|alter|drop|delete|grant|revoke|explain|kill',
};
const leadingComments = /^(?:\s|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)*/;

/** Whether an unlabelled block is clearly SQL: it splits without problems and every statement starts with a keyword. */
export function looksLikeSql(text: string, dialect: SqlDialect['id']): boolean {
  const { problems, ...script } = dialect === 'tsql' ? splitBatches(text) : parseScript(text);
  const statements = 'batches' in script ? script.batches : script.statements;
  // Query plans print lines such as "Update on orders", and shell scripts "set -e".
  const opening = new RegExp(`^\\(*(?:${openingWords[dialect]})(?=$|[\\s(*;"'\`\\[])(?!\\s+(?:on\\b|-[a-z]))`, 'i');
  return !problems.length && statements.length > 0 &&
    statements.every(statement => opening.test(statement.text.replace(leadingComments, '')));
}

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
const listItem = /^[ \t]*([-+*]|\d{1,9}[.)])[ \t]+([^ \t].*)$/s;
const heading = /^ {0,3}(#{1,4})(?=[ \t]|$)(.*)$/s;
const headingTags = ['h3', 'h4', 'h5', 'h6'] as const;

interface Fence { marker: string; info: string; indent: number }

function openingFence(line: string): Fence | null {
  const content = listItem.exec(line)?.[2] ?? line;
  const match = fence.exec(content);
  if (!match || (match[2][0] === '`' && match[3].includes('`'))) return null;
  return { marker: match[2], info: trimLayout(match[3]), indent: line.length - content.length + match[1].length };
}

function closesFence(line: string, marker: string) {
  const match = fence.exec(line);
  return match && match[2].startsWith(marker) && !trimLayout(match[3]);
}

export interface ReplyTail { text: string; continuedFence?: string }
const MAX_ANSWER = 65536;

/** When the transcript drops the opening line, carry its marker forward without the
 * language. The remaining code stays literal and can never acquire an insert button. */
export function appendReply(previous: ReplyTail, delta: string): ReplyTail {
  const text = previous.text + delta;
  let continuedFence = previous.continuedFence;
  const cut = text.length - MAX_ANSWER;
  let start = 0;
  while (start < cut) {
    const end = text.indexOf('\n', start);
    const line = text.slice(start, end < 0 ? undefined : end).replace(/\r$/, '');
    const opening = continuedFence ? null : openingFence(line);
    if (opening) continuedFence = opening.marker;
    else if (continuedFence && closesFence(line, continuedFence)) continuedFence = undefined;
    else if (end < 0 || end > cut) {
      // Keep the end of long lines, but never interpret a newly exposed fragment as a fence.
      const first = text.charCodeAt(cut + 1);
      const skip = first >= 0xdc00 && first <= 0xdfff ? 2 : 1;
      return { text: '…' + text.slice(cut + skip), continuedFence };
    }
    if (end < 0) return { text: '', continuedFence };
    start = end + 1;
  }
  return { text: text.slice(start), continuedFence };
}

function stripIndent(line: string, width: number) {
  let i = 0;
  while (i < width && (line[i] === ' ' || line[i] === '\t')) i++;
  return line.slice(i);
}

/** One forward pass, with one line of lookahead for a table. Keep incomplete input readable during streaming. */
export function parseReply(text: string, continuedFence?: string): ReplyBlock[] {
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
  const readCode = ({ marker, info, indent }: Fence): ReplyCode => {
    const start = i;
    while (i < lines.length && !closesFence(lines[i], marker)) i++;
    // Preserve line endings inside code, excluding the break that introduces the closing fence.
    const body = raw.slice(start, i);
    if (body.length) body[body.length - 1] = lines[i - 1];
    const closed = i < lines.length;
    if (closed) i++;
    return { kind: 'code', info, closed, text: body.map(line => stripIndent(line, indent)).join('\n') };
  };
  if (continuedFence) blocks.push({ ...readCode({ marker: continuedFence, info: '', indent: 0 }), cut: true });
  while (i < lines.length) {
    const line = lines[i++];
    if (/^[ \t]*$/.test(line)) { flush(); continue; }

    let item = listItem.exec(line);
    if (item) {
      flush();
      const ordered = /^\d/.test(item[1]);
      const items: ListItem[] = [];
      while (item) {
        const opening = openingFence(item[0]);
        items.push({ number: ordered ? Number.parseInt(item[1], 10) : undefined, content: opening ? readCode(opening) : item[2] });
        item = i < lines.length ? listItem.exec(lines[i]) : null;
        if (!item || /^\d/.test(item[1]) !== ordered) break;
        i++;
      }
      blocks.push({ kind: 'list', items });
      continue;
    }

    const opening = openingFence(line);
    if (opening) {
      flush();
      blocks.push(readCode(opening));
      continue;
    }

    const header = cells(line);
    const separator = header && i < lines.length ? cells(lines[i]) : null;
    if (header && separator && header.length === separator.length && separator.every(cell => /^:?-{2,}:?$/.test(cell))) {
      flush();
      i++;
      const rows: string[][] = [];
      while (i < lines.length && !openingFence(lines[i])) {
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

    paragraph.push(line);
  }
  flush();
  return blocks;
}

const MAX_STATEMENTS = 50;

// Several engines use the MySQL splitter as a fallback. Prefer one button even for a false
// positive inside a string over exposing a fragment of a comment as an independent statement.
function ambiguousComments(sql: string, mysql: boolean) {
  if (/--\S/.test(sql) || (!mysql && /#|\/\//.test(sql))) return true;
  let inComment = false;
  for (const match of sql.matchAll(/\/\*|\*\//g)) {
    const opening = match[0] === '/*';
    if (opening === inComment) return true;
    inComment = opening;
  }
  return inComment;
}

/** Use the editor's ranges, keeping semicolons and comments. Never expand GO counts or detach delimiter directives. */
export function replyStatements(sql: string, dialect: SqlDialect['id'], engine: string): string[] {
  const mysql = engine === 'mysql' || engine === 'mariadb';
  if (ambiguousComments(sql, mysql)) return [sql];
  if (dialect === 'tsql') {
    const { batches, problems } = splitBatches(sql);
    if (problems.length || !batches.length || batches.length > MAX_STATEMENTS ||
        batches.some(batch => batch.repeat !== 1) || visibleText(sql) !== sql ||
        /^[ \t]*go(?:[ \t]+\d+)?[ \t]*--/im.test(sql)) return [sql];
    return batches.map(batch => batch.text);
  }
  // The shared semicolon splitter doesn't understand dollar quotes, procedural blocks
  // or other engines' escaping and identifier rules.
  if (/\$[\p{L}\p{M}\p{N}_]*\$/u.test(sql) ||
      /\bend[ \t\r\n]+(?:repeat|if|loop|while|case|for)\b/i.test(sql) ||
      /(?:^|[\s;])delimiter[ \t]|\b(?:begin|declare)\b/i.test(sql) ||
      /(?:^|;|\n|\*\/)[^\S\n]*(?:end|else|elsif|elseif)\b/i.test(sql) ||
      (dialect === 'oracle' && /\b(?:(?:package|type)\b|n?q')/i.test(sql)) ||
      (!mysql && /\\|\[/.test(sql))) return [sql];
  const { statements, problems, delimiters } = parseScript(sql);
  if (problems.length || delimiters.length || statements.length < 2 || statements.length > MAX_STATEMENTS) return [sql];
  const parts: string[] = [];
  let start = 0;
  for (const statement of statements) {
    // The splitter skips empty statements, possibly with comments attached.
    if (sql.slice(start, statement.from).includes(';')) return [sql];
    if (statement === statements.at(-1)) break;
    let end = statement.to;
    while (end < sql.length && /[ \t\n]/.test(sql[end])) end++;
    if (sql[end] !== ';') return [sql];
    parts.push(trimLayout(sql.slice(start, end + 1)));
    start = end + 1;
  }
  parts.push(trimLayout(sql.slice(start)));
  return parts;
}
