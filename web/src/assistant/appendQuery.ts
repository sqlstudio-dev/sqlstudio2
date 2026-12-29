import { splitBatches } from '../sql/batches';
import type { SqlDialect } from '../sql/dialects';

/** Locate the last token before trailing comments, without treating punctuation inside literals as SQL. */
function codeEnd(sql: string, engine: string): number | null {
  const mysql = engine === 'mysql' || engine === 'mariadb';
  const postgres = engine === 'postgresql' || engine === 'duckdb';
  const nested = postgres || engine === 'tsql';
  const dollar = /\$(?:[\p{L}_][\p{L}\p{M}\p{N}_]*)?\$/uy;
  let end = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }
    if ((mysql && ch === '#') || (sql.startsWith('--', i) && (!mysql || /\s/.test(sql[i + 2] ?? ' ')))) {
      const newline = sql.indexOf('\n', i);
      if (newline < 0) break;
      i = newline + 1;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (depth && i < sql.length) {
        if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else if (nested && sql.startsWith('/*', i)) { depth++; i += 2; }
        else i++;
      }
      if (depth) return null;
      continue;
    }
    dollar.lastIndex = i;
    const tag = postgres && ch === '$' && !/[\w$]/.test(sql[i - 1] ?? '') ? dollar.exec(sql)?.[0] : undefined;
    if (tag) {
      const close = sql.indexOf(tag, i + tag.length);
      if (close < 0) return null;
      i = close + tag.length;
    } else if (engine === 'oracle' && /[qQ]/.test(ch) && sql[i + 1] === "'" && sql[i + 2]) {
      const open = sql[i + 2];
      const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };
      const close = sql.indexOf((pairs[open] ?? open) + "'", i + 3);
      if (close < 0) return null;
      i = close + 2;
    } else if (ch === "'" || ch === '"' || ch === '`' || (engine === 'sqlite' && ch === '[')) {
      const quote = ch === '[' ? ']' : ch;
      const escapes = mysql || (postgres && /[eE]/.test(sql[i - 1] ?? ''));
      for (i++; ; i++) {
        if (i >= sql.length) return null;
        if (escapes && sql[i] === '\\') { i++; continue; }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i++; continue; }
          i++;
          break;
        }
      }
    } else i++;
    end = i;
  }
  return end;
}

const blankLine = (text: string) => /\n[ \t]*\n[ \t]*$/.test(text) ? '' : /\n[ \t]*$/.test(text) ? '\n' : '\n\n';

/** Replace just the suffix, so a missing terminator, trailing comments and the new selection share one undo step. */
export function appendQuery(before: string, sql: string, dialect: SqlDialect['id'], engine: string) {
  let from = before.length;
  let prefix = '';
  if (!before.trim()) from = 0;
  else if (dialect === 'tsql') {
    // Run treats a whole batch as one unit. A final GO already separates it, even with comments afterwards.
    const { batches, problems } = splitBatches(before);
    if (problems.length) return null;
    const last = batches.at(-1);
    const needsGo = last && last.to === before.trimEnd().length && codeEnd(last.text, 'tsql') &&
      !/^\s*go(?:[ \t]+\d+)?[ \t]*(?:--[^\n]*)?(?:\n|$)/i.test(sql);
    prefix = needsGo ? (before.endsWith('\n') ? '' : '\n') + 'GO\n\n' : blankLine(before);
  } else {
    const end = codeEnd(before, engine);
    if (end === null) return null;
    if (end && before[end - 1] !== ';') {
      from = end;
      prefix = ';' + before.slice(end);
    }
    prefix += blankLine(before);
  }
  return { from, text: prefix + sql, selectFrom: from + prefix.length };
}
