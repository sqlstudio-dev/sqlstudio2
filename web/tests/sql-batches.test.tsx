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


import { describe, expect, it } from 'vitest';
import { sqlDiagnostics } from '../src/editor/sqlEditorExtensions';
import { batchStatements, splitBatches } from '../src/sql/batches';
import { mysqlDialect, tsqlDialect } from '../src/sql/dialects';

const texts = (sql: string) => splitBatches(sql).batches.map((batch) => [batch.text, batch.repeat]);

describe('SQL Server GO batches', () => {
  it('splits at GO lines in any case, with counts and trailing comments, and keeps semicolons inside batches', () => {
    expect(texts('SELECT 1;\nSELECT 2;\ngo\nCREATE PROCEDURE p AS BEGIN SELECT 1; SELECT 2; END\nGO 3\r\nSELECT 3\n  Go  -- done\n')).toEqual([
      ['SELECT 1;\nSELECT 2;', 1], ['CREATE PROCEDURE p AS BEGIN SELECT 1; SELECT 2; END', 3], ['SELECT 3', 1]]);
    expect(batchStatements(splitBatches('SELECT 1\nGO 2\nSELECT 2'))).toEqual(['SELECT 1', 'SELECT 1', 'SELECT 2']);
  });

  it('ignores GO inside strings, quoted identifiers and comments, and words that start with GO', () => {
    const script = "SELECT 'a\nGO\nb', N'it''s\ngo', [col\nGO], \"x\nGO\"\n/* outer /* nested\nGO\n*/ still comment\nGO\n*/\n-- GO\nGOTO label\nSELECT go_table FROM t\nGO";
    const { batches, problems } = splitBatches(script);
    expect(problems).toEqual([]);
    expect(batches).toHaveLength(1);
    expect(batches[0].text).toContain('SELECT go_table FROM t');
  });

  it('reports unterminated literals and comments, and GO 0', () => {
    expect(splitBatches("SELECT 'open\nGO").problems[0].message).toBe('Unterminated string.');
    expect(splitBatches('SELECT [open\nGO').problems[0].message).toBe('Unterminated quoted identifier.');
    expect(splitBatches('/* /* */\nGO').problems[0].message).toBe('Unterminated comment.');
    expect(splitBatches('SELECT 1\nGO 0').problems[0].message).toBe('GO needs a count of at least 1.');
    expect(sqlDiagnostics("SELECT 'x", 'mssql')[0].message).toBe('Unterminated string.');
    // A body with ';' is fine in T-SQL (no DELIMITER needed), unlike MySQL.
    expect(sqlDiagnostics('CREATE PROCEDURE p AS BEGIN SELECT 1; END', 'mssql')).toEqual([]);
  });

  it('runs the batch at the cursor, the selection, or everything, in order', () => {
    const sql = 'SELECT 1\nGO\nSELECT 2\nGO 2\nSELECT 3';
    expect(tsqlDialect.runTarget(sql, { from: 14, to: 14 }, 'current')).toEqual({ statements: ['SELECT 2', 'SELECT 2'], sql: 'SELECT 2\nGO\nSELECT 2' });
    expect(tsqlDialect.runTarget(sql, { from: 0, to: 8 }, 'current')).toEqual({ statements: ['SELECT 1'], sql: 'SELECT 1' });
    expect(tsqlDialect.runTarget(sql, { from: 0, to: 0 }, 'all')!).toMatchObject({ statements: ['SELECT 1', 'SELECT 2', 'SELECT 2', 'SELECT 3'] });
    expect(tsqlDialect.runTarget("SELECT 'x", { from: 0, to: 0 }, 'all')).toEqual({ error: 'Unterminated string.' });
    expect(tsqlDialect.script('SELECT 1\nGO\nSELECT 2')).toEqual({ statements: ['SELECT 1', 'SELECT 2'] });
    // MySQL keeps its own rules: statements by ';' and DELIMITER, GO is just text.
    expect(mysqlDialect.script('SELECT 1; SELECT 2')).toEqual({ statements: ['SELECT 1', 'SELECT 2'] });
  });
});
