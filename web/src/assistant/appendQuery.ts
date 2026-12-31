import { splitBatches } from '../sql/batches';
import type { SqlDialect } from '../sql/dialects';
import { parseScript } from '../sql/statements';

/** What each engine reads as a comment or a literal. Every engine has `--` and block comments, and doubles a quote to escape it. */
interface Lexis {
  /** Block comments nest. Assumed where unknown, so SQL never lands in a comment that is still open. */
  nested: boolean;
  /** Line comments besides `--`. */
  line?: RegExp;
  /** `--` starts a comment only before whitespace. */
  spacedDashes?: boolean;
  /** Quotes in which a backslash escapes the next character. */
  backslash?: string;
  /** With `backslash` only: a prefix that turns escapes off (`off`), or the only one that turns them on (`on`). */
  prefix?: { letter: RegExp; escapes: 'on' | 'off' };
  /** Dollar-quoted text: `$$…$$`, or also `$tag$…$tag$`. */
  dollar?: 'plain' | 'tagged';
  /** `[…]` quotes a name; `]]` stands for `]`. */
  brackets?: boolean;
  /** `q'[…]'` literals. */
  qQuotes?: boolean;
}

const mysql: Lexis = { nested: false, line: /#/y, spacedDashes: true, backslash: '\'"' };
const postgres: Lexis = { nested: true, backslash: "'", prefix: { letter: /e/i, escapes: 'on' }, dollar: 'tagged' };
const standard: Lexis = { nested: true };
const engines: Partial<Record<string, Lexis>> = {
  mysql, mariadb: mysql,
  postgresql: postgres, postgres, timescaledb: postgres, duckdb: postgres,
  tsql: { nested: true, brackets: true },
  access: { nested: true, spacedDashes: true, brackets: true },
  sqlite: { nested: false, brackets: true },
  oracle: { nested: false, qQuotes: true },
  clickhouse: { nested: true, line: /#[ !]/y, backslash: '\'"`', dollar: 'tagged' },
  databricks: { nested: true, backslash: '\'"', prefix: { letter: /r/i, escapes: 'off' } },
  snowflake: { nested: true, line: /\/\//y, backslash: "'", dollar: 'plain' },
  h2: { nested: true, line: /\/\//y, dollar: 'plain' },
};

const at = (pattern: RegExp, sql: string, index: number) => { pattern.lastIndex = index; return pattern.exec(sql)?.[0]; };

/** Where the last token before trailing comments ends, or null inside an open literal or comment. Punctuation in literals is not SQL. */
function codeEnd(sql: string, lexis: Lexis): number | null {
  const dollar = lexis.dollar === 'tagged' ? /\$(?:[\p{L}_][\p{L}\p{M}\p{N}_]*)?\$/uy : /\$\$/y;
  let end = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }
    if ((sql.startsWith('--', i) && (!lexis.spacedDashes || /\s/.test(sql[i + 2] ?? ' '))) || (lexis.line && at(lexis.line, sql, i))) {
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
        else if (lexis.nested && sql.startsWith('/*', i)) { depth++; i += 2; }
        else i++;
      }
      if (depth) return null;
      continue;
    }
    const tag = lexis.dollar && ch === '$' && !/[\w$]/.test(sql[i - 1] ?? '') ? at(dollar, sql, i) : undefined;
    if (tag) {
      const close = sql.indexOf(tag, i + tag.length);
      if (close < 0) return null;
      i = close + tag.length;
    } else if (lexis.qQuotes && /[qQ]/.test(ch) && sql[i + 1] === "'" && sql[i + 2]) {
      const open = sql[i + 2];
      const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };
      const close = sql.indexOf((pairs[open] ?? open) + "'", i + 3);
      if (close < 0) return null;
      i = close + 2;
    } else if (ch === "'" || ch === '"' || ch === '`' || (lexis.brackets && ch === '[')) {
      const quote = ch === '[' ? ']' : ch;
      // A prefix is a word of its own: the E of LIKE'…' is not one.
      const prefixed = !!lexis.prefix?.letter.test(sql[i - 1] ?? '') && !/[\w$]/.test(sql[i - 2] ?? '');
      const escapes = !!lexis.backslash?.includes(ch) && (!lexis.prefix || prefixed === (lexis.prefix.escapes === 'on'));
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
    const needsGo = last && last.to === before.trimEnd().length && codeEnd(last.text, engines.tsql!) &&
      !/^\s*go(?:[ \t]+\d+)?[ \t]*(?:--[^\n]*)?(?:\n|$)/i.test(sql);
    prefix = needsGo ? (before.endsWith('\n') ? '' : '\n') + 'GO\n\n' : blankLine(before);
  } else {
    const lexis = engines[engine] ?? standard;
    const end = codeEnd(before, lexis);
    if (end === null) return null;
    const delimiter = lexis === mysql ? parseScript(before).delimiters.at(-1)?.delimiter ?? ';' : ';';
    const code = before.slice(0, end);
    // A lone slash already ends an Oracle block.
    if (end && !code.endsWith(delimiter) && !(engine === 'oracle' && /(?:^|\n)[ \t]*\/$/.test(code))) {
      from = end;
      prefix = delimiter + before.slice(end);
    }
    if (delimiter !== ';') prefix += (before.endsWith('\n') ? '' : '\n') + 'DELIMITER ;\n\n';
    else prefix += blankLine(before);
  }
  return { from, text: prefix + sql, selectFrom: from + prefix.length };
}
