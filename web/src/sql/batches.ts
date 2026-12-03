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


import type { SqlProblem, SqlStatement } from './statements';

/** One SQL Server batch: the text between GO lines, sent to the server as one request `repeat` times. */
export interface SqlBatch extends SqlStatement { repeat: number }
export interface BatchScript { batches: SqlBatch[]; problems: SqlProblem[] }

/** `GO`, `go 3`, `GO -- comment` on a line of its own; GO is a client command, never sent to the server. */
const SEPARATOR = /^[ \t]*go(?:[ \t]+(\d+))?[ \t]*(?:--.*)?$/i;

/**
 * Splits a T-SQL script at GO lines, as sqlcmd and SSMS do. GO inside strings (`'…'`, `N'…'`), quoted identifiers
 * (`[…]`, `"…"`) and comments (`-- …`, nested `/* … *\/`) is text, not a separator. Semicolons do not split: a batch
 * may hold many statements and is sent whole, so CREATE PROCEDURE and CREATE TRIGGER keep their bodies.
 */
export function splitBatches(sql: string): BatchScript {
  const batches: SqlBatch[] = [];
  const problems: SqlProblem[] = [];
  let start = 0;
  let index = 0;
  let lineStart = true;
  const close = (end: number, repeat: number) => {
    const raw = sql.slice(start, end);
    const text = raw.trim();
    if (text) {
      const from = start + raw.indexOf(text);
      batches.push({ from, to: from + text.length, text, repeat });
    }
  };
  while (index < sql.length) {
    if (lineStart) {
      const end = sql.indexOf('\n', index);
      const line = sql.slice(index, end < 0 ? sql.length : end).replace(/\r$/, '');
      const match = SEPARATOR.exec(line);
      if (match) {
        const repeat = match[1] === undefined ? 1 : Number(match[1]);
        if (repeat < 1) problems.push({ from: index, to: index + line.length, message: 'GO needs a count of at least 1.', severity: 'error' });
        close(index, Math.max(1, repeat));
        index = end < 0 ? sql.length : end + 1;
        start = index;
        continue;
      }
    }
    const char = sql[index];
    lineStart = false;
    if (char === '\n') { lineStart = true; index += 1; continue; }
    const quote = char === "'" ? "'" : char === '"' ? '"' : char === '[' ? ']' : null;
    if (quote) {
      let end = index + 1;
      for (;;) {
        const next = sql.indexOf(quote, end);
        if (next < 0) { end = -1; break; }
        if (sql[next + 1] === quote) { end = next + 2; continue; }
        end = next + 1;
        break;
      }
      if (end < 0) {
        problems.push({ from: index, to: sql.length, message: char === "'" ? 'Unterminated string.' : 'Unterminated quoted identifier.', severity: 'error' });
        index = sql.length;
      } else index = end;
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      const end = sql.indexOf('\n', index);
      index = end < 0 ? sql.length : end;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      // T-SQL block comments nest.
      let depth = 0;
      let at = index;
      while (at < sql.length) {
        if (sql.startsWith('/*', at)) { depth += 1; at += 2; } else if (sql.startsWith('*/', at)) { depth -= 1; at += 2; if (!depth) break; } else at += 1;
      }
      if (depth) problems.push({ from: index, to: sql.length, message: 'Unterminated comment.', severity: 'error' });
      index = at;
      continue;
    }
    index += 1;
  }
  close(sql.length, 1);
  return { batches, problems };
}

/** The statements to send for a script: each batch, as many times as its GO count says. */
export const batchStatements = (script: BatchScript) => script.batches.flatMap((batch) => Array.from({ length: batch.repeat }, () => batch.text));
