/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

/**
 * MySQL script structure, as the mysql command-line client splits it: statements end at the current delimiter outside
 * strings, quoted identifiers and comments; `DELIMITER x` lines change the delimiter and are not sent to the server.
 * This is not a SQL parser: it finds statement boundaries and the problems detectable without one.
 */

export interface SqlStatement {
  /** Range of the statement text in the script, without its delimiter and surrounding whitespace. */
  from: number; to: number;
  text: string;
  /** Set when the statement must not be run as is. */
  problem?: string;
}

export interface SqlProblem { from: number; to: number; message: string; severity: 'error' | 'warning' }
export interface SqlScript {
  statements: SqlStatement[]; problems: SqlProblem[];
  /** Where DELIMITER commands changed the delimiter, in order. */
  delimiters: { at: number; delimiter: string }[];
}

interface Literal { end: number; unterminated?: 'string' | 'identifier' | 'comment' }

/** The literal or comment starting at `i`, or null when `i` starts ordinary code. */
function literalAt(sql: string, i: number): Literal | null {
  const ch = sql[i];
  if (ch === "'" || ch === '"' || ch === '`') {
    for (let j = i + 1; j < sql.length; j++) {
      const c = sql[j];
      if (c === '\\' && ch !== '`') { j++; continue; }
      if (c === ch) {
        if (sql[j + 1] === ch) { j++; continue; }
        return { end: j + 1 };
      }
    }
    return { end: sql.length, unterminated: ch === '`' ? 'identifier' : 'string' };
  }
  // MySQL needs whitespace (or the end) after "--" for it to start a comment.
  if (ch === '#' || (ch === '-' && sql[i + 1] === '-' && (i + 2 >= sql.length || /\s/.test(sql[i + 2])))) {
    const end = sql.indexOf('\n', i);
    return { end: end < 0 ? sql.length : end };
  }
  if (ch === '/' && sql[i + 1] === '*') {
    const end = sql.indexOf('*/', i + 2);
    return end < 0 ? { end: sql.length, unterminated: 'comment' } : { end: end + 2 };
  }
  return null;
}

/** Upper-case words outside literals and comments, in order. */
function codeWords(sql: string, from: number, to: number): string[] {
  const words: string[] = [];
  let i = from;
  while (i < to) {
    const literal = literalAt(sql, i);
    if (literal) { i = Math.min(literal.end, to); continue; }
    const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i, Math.min(to, i + 64)));
    if (match && !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? '')) { words.push(match[0].toUpperCase()); i += match[0].length; continue; }
    i++;
  }
  return words;
}

const BLOCK_ENDINGS = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT']);
/** BEGIN…END and CASE…END blocks opened minus closed; END IF/LOOP/WHILE/REPEAT close other constructs. */
function blockDepth(words: string[]): number {
  let depth = 0;
  words.forEach((word, index) => {
    if (word === 'BEGIN' || (word === 'CASE' && words[index - 1] !== 'END')) depth++;
    else if (word === 'END' && !BLOCK_ENDINGS.has(words[index + 1] ?? '')) depth--;
  });
  return depth;
}

const isStoredProgram = (words: string[]) => words[0] === 'CREATE' && words.slice(1, 8).some((word) => ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT'].includes(word));
export const SPLIT_ROUTINE_PROBLEM = "This stored program's body contains ';', which also ends statements here. Put DELIMITER $$ on a line before it, end it with $$, then DELIMITER ; after it.";

export function parseScript(sql: string, initialDelimiter = ';'): SqlScript {
  const statements: SqlStatement[] = [];
  const problems: SqlProblem[] = [];
  const delimiters: SqlScript['delimiters'] = [];
  let delimiter = initialDelimiter;
  let start = 0;
  let blank = true;
  // A stored program split by ';': its fragments are collected into one statement that is never run.
  // (Held in an object: it is assigned inside `finish`, which control-flow narrowing cannot see.)
  const split: { pending: { from: number; depth: number } | null } = { pending: null };

  const trimmed = (from: number, to: number) => {
    while (from < to && /\s/.test(sql[from])) from++;
    while (to > from && /\s/.test(sql[to - 1])) to--;
    return { from, to };
  };
  const emit = (from: number, to: number, problem?: string) => {
    const range = trimmed(from, to);
    statements.push({ ...range, text: sql.slice(range.from, range.to), ...(problem ? { problem } : {}) });
    if (problem) problems.push({ ...range, message: problem, severity: 'error' });
  };
  const finish = (to: number) => {
    if (blank) return;
    const { pending } = split;
    if (pending) {
      pending.depth += blockDepth(codeWords(sql, start, to));
      if (pending.depth <= 0) { emit(pending.from, to, SPLIT_ROUTINE_PROBLEM); split.pending = null; }
      return;
    }
    const words = codeWords(sql, start, to);
    const depth = delimiter === ';' && isStoredProgram(words) ? blockDepth(words) : 0;
    if (depth > 0) split.pending = { from: start, depth };
    else emit(start, to);
  };

  let i = 0;
  while (i < sql.length) {
    if (blank && /^delimiter[ \t]/i.test(sql.slice(i, i + 10)) && (i === 0 || /[\s;]/.test(sql[i - 1]))) {
      const lineEnd = sql.indexOf('\n', i);
      const end = lineEnd < 0 ? sql.length : lineEnd;
      const value = sql.slice(i + 9, end).trim().split(/\s+/)[0] ?? '';
      if (!value || value.includes('\\')) problems.push({ from: i, to: end, message: 'DELIMITER needs a delimiter, such as $$ or //.', severity: 'error' });
      else { delimiter = value; delimiters.push({ at: end, delimiter }); }
      i = end;
      start = i;
      continue;
    }
    const literal = literalAt(sql, i);
    if (literal) {
      if (literal.unterminated) {
        problems.push({ from: i, to: literal.end, severity: 'error', message:
          literal.unterminated === 'comment' ? 'Unterminated /* comment.' : literal.unterminated === 'identifier' ? 'Unterminated `quoted identifier`.' : 'Unterminated string literal.' });
      }
      const isComment = sql[i] === '#' || sql[i] === '-' || sql[i] === '/';
      if (!isComment) blank = false;
      i = literal.end;
      continue;
    }
    if (sql.startsWith(delimiter, i)) {
      finish(i);
      i += delimiter.length;
      start = i;
      blank = true;
      continue;
    }
    if (!/\s/.test(sql[i])) blank = false;
    i++;
  }
  finish(sql.length);
  if (split.pending) emit(split.pending.from, sql.length, SPLIT_ROUTINE_PROBLEM);

  for (const statement of statements) problems.push(...parenthesisProblems(sql, statement));
  problems.sort((a, b) => a.from - b.from);
  return { statements, problems, delimiters };
}

function parenthesisProblems(sql: string, statement: SqlStatement): SqlProblem[] {
  const open: number[] = [];
  const problems: SqlProblem[] = [];
  let i = statement.from;
  while (i < statement.to) {
    const literal = literalAt(sql, i);
    if (literal) { i = literal.end; continue; }
    if (sql[i] === '(') open.push(i);
    else if (sql[i] === ')') {
      if (open.length) open.pop();
      else problems.push({ from: i, to: i + 1, message: 'Closing parenthesis without an opening one.', severity: 'error' });
    }
    i++;
  }
  return problems.concat(open.map((at) => ({ from: at, to: at + 1, message: 'Unclosed parenthesis.', severity: 'error' as const })));
}

/** The statement the caret is in; between statements, the one just before it, else the next one. */
export function statementAt(script: SqlScript, position: number): SqlStatement | null {
  const { statements } = script;
  const containing = statements.find((statement) => position >= statement.from && position <= statement.to);
  if (containing) return containing;
  const before = statements.filter((statement) => statement.to <= position).at(-1);
  return before ?? statements.find((statement) => statement.from >= position) ?? null;
}

/** The delimiter in effect at `position`. */
export const delimiterAt = (script: SqlScript, position: number) =>
  script.delimiters.filter((change) => change.at <= position).at(-1)?.delimiter ?? ';';

export type RunScope = 'current' | 'all';
/** What Run sends: statements in order, or why nothing may be sent; null when there is nothing to run. */
export type RunTarget = { statements: string[]; sql: string } | { error: string } | null;

/**
 * Run (`current`) sends the selection when there is one, else the statement at the caret; Run All (`all`) sends every
 * statement. A stored program split by ';' is refused rather than sent in fragments.
 */
export function runTarget(sql: string, selection: { from: number; to: number }, scope: RunScope): RunTarget {
  const script = parseScript(sql);
  let statements: SqlStatement[];
  if (scope === 'all') statements = script.statements;
  else if (selection.from !== selection.to) {
    const from = Math.min(selection.from, selection.to);
    const to = Math.max(selection.from, selection.to);
    statements = parseScript(sql.slice(from, to), delimiterAt(script, from)).statements;
  } else {
    const statement = statementAt(script, selection.from);
    statements = statement ? [statement] : [];
  }
  const broken = statements.find((statement) => statement.problem);
  if (broken) return { error: broken.problem! };
  if (!statements.length) return null;
  const texts = statements.map((statement) => statement.text);
  return { statements: texts, sql: texts.join(';\n') };
}
