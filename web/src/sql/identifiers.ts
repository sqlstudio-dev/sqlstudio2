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

import type { ColumnItem } from '../models/metadata';

/** A MySQL identifier in backticks, with embedded backticks doubled. Safe for any schema or object name. */
export function quoteIdentifier(name: string): string {
  if (name.includes('\0')) throw new Error('Identifiers cannot contain NUL characters.');
  return '`' + name.replaceAll('`', '``') + '`';
}

/** `schema`.`object`, or just `object` when there is no schema. */
export function qualifiedName(schema: string | null | undefined, name: string): string {
  return schema ? `${quoteIdentifier(schema)}.${quoteIdentifier(name)}` : quoteIdentifier(name);
}

/** Unquoted dotted name for copying, e.g. sakila.film. */
export const plainQualifiedName = (...parts: string[]) => parts.join('.');

/** Inserts a name as typed text: plain when it is a simple identifier, quoted otherwise. */
export function identifierForEditor(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) && !RESERVED.has(name.toUpperCase()) ? name : quoteIdentifier(name);
}

/** Keywords that need quoting when used as names; enough to keep inserted names valid in common statements. */
const RESERVED = new Set(['ADD', 'ALL', 'ALTER', 'AND', 'AS', 'ASC', 'BETWEEN', 'BY', 'CALL', 'CASE', 'CHECK', 'COLUMN', 'CONSTRAINT',
  'CREATE', 'CROSS', 'DATABASE', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT', 'DROP', 'ELSE', 'EXISTS', 'FOR', 'FOREIGN', 'FROM', 'FUNCTION',
  'GROUP', 'HAVING', 'IN', 'INDEX', 'INNER', 'INSERT', 'INTERVAL', 'INTO', 'IS', 'JOIN', 'KEY', 'KEYS', 'LEFT', 'LIKE', 'LIMIT', 'NOT',
  'NULL', 'ON', 'OR', 'ORDER', 'OUTER', 'PRIMARY', 'PROCEDURE', 'REFERENCES', 'RIGHT', 'SCHEMA', 'SELECT', 'SET', 'TABLE', 'THEN',
  'TO', 'TRIGGER', 'UNION', 'UNIQUE', 'UPDATE', 'USE', 'USING', 'VALUES', 'VIEW', 'WHEN', 'WHERE', 'WITH']);

export const DEFAULT_PREVIEW_LIMIT = 1000;

export function selectRowsSql(schema: string, table: string, limit: number | null): string {
  return `SELECT * FROM ${qualifiedName(schema, table)}${limit === null ? '' : ` LIMIT ${Math.max(1, Math.floor(limit))}`};`;
}

export type DdlObjectKind = 'table' | 'view' | 'procedure' | 'function' | 'trigger';
export function showCreateSql(kind: DdlObjectKind, schema: string, name: string): string {
  return `SHOW CREATE ${kind.toUpperCase()} ${qualifiedName(schema, name)};`;
}

/** A CALL for procedures or a SELECT for functions; arguments are left for the user to fill in. */
export function routineTemplateSql(kind: 'procedure' | 'function', schema: string, name: string): string {
  return kind === 'procedure' ? `CALL ${qualifiedName(schema, name)}();` : `SELECT ${qualifiedName(schema, name)}();`;
}

export const useSchemaSql = (schema: string) => `USE ${quoteIdentifier(schema)};`;

/** Templates opened (not run) by the explorer's Create actions. */
export function createObjectTemplate(kind: 'table' | 'view' | 'procedure' | 'function', schema: string): string {
  const target = (name: string) => qualifiedName(schema, name);
  switch (kind) {
    case 'table': return `CREATE TABLE ${target('new_table')} (\n  id INT NOT NULL AUTO_INCREMENT,\n  PRIMARY KEY (id)\n);`;
    case 'view': return `CREATE VIEW ${target('new_view')} AS\nSELECT 1;`;
    case 'procedure': return `DELIMITER $$\nCREATE PROCEDURE ${target('new_procedure')}()\nBEGIN\n  SELECT 1;\nEND$$\nDELIMITER ;`;
    case 'function': return `DELIMITER $$\nCREATE FUNCTION ${target('new_function')}() RETURNS INT\nDETERMINISTIC\nBEGIN\n  RETURN 1;\nEND$$\nDELIMITER ;`;
  }
}

/** Opened (not run) by Alter Table…: a starting point whose clause the user edits before running. */
export function alterTableTemplate(schema: string, table: string): string {
  return `ALTER TABLE ${qualifiedName(schema, table)}\n  ADD COLUMN \`new_column\` VARCHAR(255) NULL;`;
}

/**
 * Opened (not run) by Alter Column…, pre-filled with the column's type, nullability and AUTO_INCREMENT. MODIFY replaces
 * the whole definition, so the leading comment reminds the user to restore DEFAULT, COMMENT and generated clauses.
 */
export function alterColumnTemplate(schema: string, table: string, column: ColumnItem): string {
  const autoIncrement = /\bauto_increment\b/i.test(column.extra) ? ' AUTO_INCREMENT' : '';
  return '-- MODIFY replaces the whole column definition: add DEFAULT, COMMENT or generated clauses the column should keep.\n'
    + `ALTER TABLE ${qualifiedName(schema, table)}\n  MODIFY COLUMN ${quoteIdentifier(column.name)} ${column.type}`
    + `${column.nullable === 'NO' ? ' NOT NULL' : ' NULL'}${autoIncrement};`;
}

/** What a Drop action removes. Table parts are dropped with ALTER TABLE. */
export type DropTarget =
  | { kind: 'schema'; schema: string }
  | { kind: 'table' | 'view' | 'procedure' | 'function' | 'trigger'; schema: string; name: string }
  | { kind: 'column' | 'index' | 'foreignKey'; schema: string; table: string; name: string; primary?: boolean;
    /** A UNIQUE constraint rather than a unique index, where the engine distinguishes them. */ constraint?: boolean };

export function dropSql(target: DropTarget): string {
  switch (target.kind) {
    case 'schema': return `DROP SCHEMA ${quoteIdentifier(target.schema)};`;
    case 'table': case 'view': case 'procedure': case 'function': case 'trigger':
      return `DROP ${target.kind.toUpperCase()} ${qualifiedName(target.schema, target.name)};`;
    case 'column': return `ALTER TABLE ${qualifiedName(target.schema, target.table)} DROP COLUMN ${quoteIdentifier(target.name)};`;
    case 'index': return `ALTER TABLE ${qualifiedName(target.schema, target.table)} DROP ${target.primary ? 'PRIMARY KEY' : `INDEX ${quoteIdentifier(target.name)}`};`;
    case 'foreignKey': return `ALTER TABLE ${qualifiedName(target.schema, target.table)} DROP FOREIGN KEY ${quoteIdentifier(target.name)};`;
  }
}
