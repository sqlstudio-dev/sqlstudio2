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
import {
  alterColumnTemplate, alterTableTemplate, createObjectTemplate, dropSql, identifierForEditor, plainQualifiedName, qualifiedName, quoteIdentifier, routineTemplateSql, selectRowsSql, showCreateSql, useSchemaSql,
} from '../src/sql/identifiers';
import { delimiterAt, parseScript, runTarget, SPLIT_ROUTINE_PROBLEM, statementAt } from '../src/sql/statements';
import { schemaSelectedBy } from '../src/workspaces/SqlWorkspaceSession';

const texts = (sql: string) => parseScript(sql).statements.map((statement) => statement.text);

describe('Identifier quoting', () => {
  it('backtick-quotes names, doubling embedded backticks', () => {
    expect(quoteIdentifier('film')).toBe('`film`');
    expect(quoteIdentifier('we`ird name')).toBe('`we``ird name`');
    expect(quoteIdentifier('x`; DROP TABLE t; --')).toBe('`x``; DROP TABLE t; --`');
    expect(() => quoteIdentifier('a\0b')).toThrow();
    expect(qualifiedName('sakila', 'film')).toBe('`sakila`.`film`');
    expect(qualifiedName(null, 'film')).toBe('`film`');
    expect(plainQualifiedName('sakila', 'film', 'title')).toBe('sakila.film.title');
  });

  it('inserts plain names only when they are simple, non-reserved identifiers', () => {
    expect(identifierForEditor('title')).toBe('title');
    expect(identifierForEditor('order')).toBe('`order`');
    expect(identifierForEditor('first name')).toBe('`first name`');
    expect(identifierForEditor('2fa')).toBe('`2fa`');
  });

  it('builds explorer statements with quoted, qualified names', () => {
    expect(selectRowsSql('sys', 'x`y', 1000)).toBe('SELECT * FROM `sys`.`x``y` LIMIT 1000;');
    expect(selectRowsSql('sys', 't', null)).toBe('SELECT * FROM `sys`.`t`;');
    expect(selectRowsSql('sys', 't', 12.7)).toBe('SELECT * FROM `sys`.`t` LIMIT 12;');
    expect(showCreateSql('table', 'sys', 't')).toBe('SHOW CREATE TABLE `sys`.`t`;');
    expect(showCreateSql('procedure', 's', 'p')).toBe('SHOW CREATE PROCEDURE `s`.`p`;');
    expect(routineTemplateSql('procedure', 's', 'p')).toBe('CALL `s`.`p`();');
    expect(routineTemplateSql('function', 's', 'f')).toBe('SELECT `s`.`f`();');
    expect(useSchemaSql('a`b')).toBe('USE `a``b`;');
    expect(createObjectTemplate('procedure', 's')).toContain('DELIMITER $$');
  });

  it('builds DROP and ALTER statements with every name quoted', () => {
    expect(dropSql({ kind: 'schema', schema: 'x`; DROP SCHEMA y; --' })).toBe('DROP SCHEMA `x``; DROP SCHEMA y; --`;');
    expect(dropSql({ kind: 'view', schema: 's', name: 'v' })).toBe('DROP VIEW `s`.`v`;');
    expect(dropSql({ kind: 'trigger', schema: 's', name: 'tr' })).toBe('DROP TRIGGER `s`.`tr`;');
    expect(dropSql({ kind: 'column', schema: 's', table: 't', name: 'c`c' })).toBe('ALTER TABLE `s`.`t` DROP COLUMN `c``c`;');
    expect(dropSql({ kind: 'index', schema: 's', table: 't', name: 'ix' })).toBe('ALTER TABLE `s`.`t` DROP INDEX `ix`;');
    expect(dropSql({ kind: 'index', schema: 's', table: 't', name: 'PRIMARY', primary: true })).toBe('ALTER TABLE `s`.`t` DROP PRIMARY KEY;');
    expect(dropSql({ kind: 'foreignKey', schema: 's', table: 't', name: 'fk' })).toBe('ALTER TABLE `s`.`t` DROP FOREIGN KEY `fk`;');
    expect(alterTableTemplate('s', 't')).toMatch(/^ALTER TABLE `s`\.`t`\n {2}ADD COLUMN/);
    const column = { name: 'id', type: 'int unsigned', nullable: 'NO', columnKey: 'PRI', defaultValue: null, extra: 'auto_increment', comment: '' } as const;
    expect(alterColumnTemplate('s', 't', column).split('\n').slice(1).join('\n')).toBe('ALTER TABLE `s`.`t`\n  MODIFY COLUMN `id` int unsigned NOT NULL AUTO_INCREMENT;');
    expect(alterColumnTemplate('s', 't', { ...column, nullable: 'YES', extra: 'DEFAULT_GENERATED' })).toMatch(/`id` int unsigned NULL;$/);
  });

  it('recognises USE statements and the schema they select', () => {
    expect(schemaSelectedBy('USE sakila')).toBe('sakila');
    expect(schemaSelectedBy('  use `my``db`; ')).toBe('my`db');
    expect(schemaSelectedBy('USE staging /* switch */')).toBe('staging');
    expect(schemaSelectedBy('USE `a#/*b*/` -- end')).toBe('a#/*b*/');
    expect(schemaSelectedBy('USE a; SELECT 1')).toBeUndefined();
    expect(schemaSelectedBy('/*!40101 SET NAMES utf8 */')).toBeNull();
    expect(schemaSelectedBy('/*!50000 USE staging */')).toBeUndefined();
    expect(schemaSelectedBy('/*M! SELECT USER() */')).toBeNull();
    expect(schemaSelectedBy('SELECT 1')).toBeNull();
  });
});

describe('Statement boundaries', () => {
  it('splits on semicolons outside strings, quoted identifiers and comments', () => {
    const sql = "SELECT 'a;b', \"c;d\", `e;f` FROM t; -- not; a split\nSELECT 2 # nor; this\n; /* x; y */ SELECT 3";
    expect(texts(sql)).toEqual(["SELECT 'a;b', \"c;d\", `e;f` FROM t", '-- not; a split\nSELECT 2 # nor; this', '/* x; y */ SELECT 3']);
  });

  it('handles escaped and doubled quotes', () => {
    expect(texts("SELECT 'it''s; ok', 'back\\'slash;'; SELECT 2")).toEqual(["SELECT 'it''s; ok', 'back\\'slash;'", 'SELECT 2']);
  });

  it('needs whitespace after -- for a comment, as MySQL does', () => {
    expect(texts('SELECT 1--1; SELECT 2')).toEqual(['SELECT 1--1', 'SELECT 2']);
  });

  it('follows DELIMITER commands and keeps routine bodies whole', () => {
    const sql = 'DELIMITER $$\nCREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND$$\nDELIMITER ;\nCALL p();';
    const script = parseScript(sql);
    expect(script.statements.map((statement) => statement.text)).toEqual(['CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND', 'CALL p()']);
    expect(script.problems).toEqual([]);
    expect(delimiterAt(script, sql.indexOf('BEGIN'))).toBe('$$');
    expect(delimiterAt(script, sql.indexOf('CALL'))).toBe(';');
  });

  it('refuses a stored program split by ";" instead of running fragments', () => {
    const sql = 'SELECT 0;\nCREATE PROCEDURE p()\nBEGIN\n  IF 1 THEN SELECT 1; END IF;\n  CASE WHEN 1 THEN SELECT 2; END CASE;\nEND;\nSELECT 9;';
    const script = parseScript(sql);
    expect(script.statements.map((statement) => statement.problem ?? statement.text)).toEqual(['SELECT 0', SPLIT_ROUTINE_PROBLEM, 'SELECT 9']);
    expect(script.statements[1].text).toContain('END CASE');
    expect(runTarget(sql, { from: sql.indexOf('IF 1'), to: sql.indexOf('IF 1') }, 'current')).toEqual({ error: SPLIT_ROUTINE_PROBLEM });
    expect(runTarget(sql, { from: 0, to: 0 }, 'all')).toEqual({ error: SPLIT_ROUTINE_PROBLEM });
    expect(runTarget(sql, { from: 3, to: 3 }, 'current')).toEqual({ statements: ['SELECT 0'], sql: 'SELECT 0' });
  });

  it('finds the statement at the cursor, or the one before it in blank space', () => {
    const sql = 'SELECT 1;\n\nSELECT 2;\n';
    const script = parseScript(sql);
    expect(statementAt(script, 2)?.text).toBe('SELECT 1');
    expect(statementAt(script, sql.indexOf('2'))?.text).toBe('SELECT 2');
    expect(statementAt(script, 10)?.text).toBe('SELECT 1');
    expect(statementAt(parseScript('   '), 1)).toBeNull();
  });
});

describe('Run targets', () => {
  const sql = 'SELECT 1;\nSELECT 2;\nSELECT 3;';
  it('runs the selection only, the current statement, or everything', () => {
    const second = sql.indexOf('SELECT 2');
    expect(runTarget(sql, { from: second, to: second + 'SELECT 2'.length }, 'current')).toEqual({ statements: ['SELECT 2'], sql: 'SELECT 2' });
    expect(runTarget(sql, { from: second + 3, to: second + 3 }, 'current')).toEqual({ statements: ['SELECT 2'], sql: 'SELECT 2' });
    expect(runTarget(sql, { from: sql.length, to: 0 }, 'current')).toEqual({ statements: ['SELECT 1', 'SELECT 2', 'SELECT 3'], sql: 'SELECT 1;\nSELECT 2;\nSELECT 3' });
    expect(runTarget(sql, { from: 0, to: 0 }, 'all')).toEqual({ statements: ['SELECT 1', 'SELECT 2', 'SELECT 3'], sql: 'SELECT 1;\nSELECT 2;\nSELECT 3' });
    expect(runTarget('  -- only a comment\n', { from: 0, to: 0 }, 'all')).toBeNull();
  });

  it('parses a selection with the delimiter in effect where it starts', () => {
    const script = 'DELIMITER //\nCREATE FUNCTION f() RETURNS INT DETERMINISTIC BEGIN RETURN 1; END//\nDELIMITER ;';
    const from = script.indexOf('CREATE');
    const to = script.indexOf('//', from) + 2;
    expect(runTarget(script, { from, to }, 'current')).toEqual({
      statements: ['CREATE FUNCTION f() RETURNS INT DETERMINISTIC BEGIN RETURN 1; END'], sql: 'CREATE FUNCTION f() RETURNS INT DETERMINISTIC BEGIN RETURN 1; END',
    });
  });
});

describe('Diagnostics', () => {
  it('reports unterminated literals and comments, and unbalanced parentheses', () => {
    const messages = (sql: string) => sqlDiagnostics(sql).map((diagnostic) => diagnostic.message);
    expect(messages("SELECT 'open")).toEqual(['Unterminated string literal.']);
    expect(messages('SELECT `open')).toEqual(['Unterminated `quoted identifier`.']);
    expect(messages('SELECT 1 /* open')).toEqual(['Unterminated /* comment.']);
    expect(messages('SELECT (1')).toEqual(['Unclosed parenthesis.']);
    expect(messages('SELECT 1)')).toEqual(['Closing parenthesis without an opening one.']);
    expect(messages("SELECT '(', `)` -- (\n")).toEqual([]);
    expect(messages('DELIMITER \nSELECT 1')).toEqual(['DELIMITER needs a delimiter, such as $$ or //.']);
    for (const diagnostic of sqlDiagnostics("SELECT 'x")) expect(diagnostic.to).toBeLessThanOrEqual("SELECT 'x".length);
  });
});
