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
import type { ConnectorPlugin } from '../models/sql';
import { batchStatements, splitBatches } from './batches';
import { parseScript, runTarget, type RunScope, type RunTarget } from './statements';
import {
  alterColumnTemplate, alterTableTemplate, createObjectTemplate, dropSql, identifierForEditor, qualifiedName, quoteIdentifier,
  routineTemplateSql, selectRowsSql, showCreateSql, useSchemaSql, type DdlObjectKind, type DropTarget,
} from './identifiers';

export type CreatableKind = 'table' | 'view' | 'procedure' | 'function';

/**
 * The SQL the editor itself writes for schema explorer actions and completion. A plugin names its dialect
 * (`sqlDialect`); actions a dialect cannot express are null and their menu entries are not offered.
 */
export interface SqlDialect {
  id: 'mysql' | 'tsql' | 'influxsql' | 'oracle';
  /** CodeMirror language for highlighting and keyword completion. */
  language: 'mysql' | 'mssql';
  quote: (name: string) => string;
  qualified: (schema: string, name: string) => string;
  /** A name as typed text: plain when it is a simple identifier, quoted otherwise. */
  forEditor: (name: string) => string;
  selectRows: (schema: string, table: string, limit: number | null) => string;
  /** The statement showing an object's definition, or null when the dialect has none for that kind. */
  definition: (kind: DdlObjectKind, schema: string, name: string) => string | null;
  routineTemplate: (kind: 'procedure' | 'function', schema: string, name: string) => string;
  /** Makes a schema the session default; null when the engine has no such statement. */
  useSchema: ((schema: string) => string) | null;
  createTemplate: (kind: CreatableKind, schema: string) => string;
  alterTable: (schema: string, table: string) => string;
  alterColumn: (schema: string, table: string, column: ColumnItem) => string;
  drop: (target: DropTarget) => string;
  /** A whole script as the statements (or batches) to send, in order; `error` when part of it cannot be sent as is. */
  script: (sql: string) => { statements: string[] } | { error: string };
  /** What Run sends: the selection, the statement (or batch) at the cursor, or everything. */
  runTarget: (sql: string, selection: { from: number; to: number }, scope: RunScope) => RunTarget;
}

function mysqlScript(sql: string): { statements: string[] } | { error: string } {
  const statements = parseScript(sql).statements;
  const broken = statements.find((statement) => statement.problem);
  return broken ? { error: broken.problem! } : { statements: statements.map((statement) => statement.text) };
}

function batchScript(sql: string): { statements: string[] } | { error: string } {
  const script = splitBatches(sql);
  return script.problems.length ? { error: script.problems[0].message } : { statements: batchStatements(script) };
}

/** SQL Server: GO lines separate batches, and a batch is the unit that runs; the cursor's batch is the current one. */
function batchRunTarget(sql: string, selection: { from: number; to: number }, scope: RunScope): RunTarget {
  const from = Math.min(selection.from, selection.to);
  const to = Math.max(selection.from, selection.to);
  let script = splitBatches(scope === 'current' && from !== to ? sql.slice(from, to) : sql);
  if (scope === 'current' && from === to) {
    const batch = script.batches.find((item) => from >= item.from && from <= item.to)
      ?? [...script.batches].reverse().find((item) => item.to <= from) ?? script.batches[0];
    script = { batches: batch ? [batch] : [], problems: script.problems.filter((problem) => batch && problem.from >= batch.from && problem.from <= batch.to) };
  }
  if (script.problems.length) return { error: script.problems[0].message };
  const statements = batchStatements(script);
  return statements.length ? { statements, sql: statements.join('\nGO\n') } : null;
}

export const mysqlDialect: SqlDialect = {
  id: 'mysql', language: 'mysql', quote: quoteIdentifier, qualified: qualifiedName, forEditor: identifierForEditor,
  selectRows: selectRowsSql, definition: showCreateSql, routineTemplate: routineTemplateSql, useSchema: useSchemaSql,
  createTemplate: createObjectTemplate, alterTable: alterTableTemplate, alterColumn: alterColumnTemplate, drop: dropSql,
  script: mysqlScript, runTarget,
};

const bracket = (name: string) => {
  if (name.includes('\0')) throw new Error('Identifiers cannot contain NUL characters.');
  return `[${name.replaceAll(']', ']]')}]`;
};
const tsqlQualified = (schema: string, name: string) => `${bracket(schema)}.${bracket(name)}`;
const nationalLiteral = (text: string) => `N'${text.replaceAll("'", "''")}'`;
const TSQL_RESERVED = new Set(['ADD', 'ALL', 'ALTER', 'AND', 'AS', 'ASC', 'BEGIN', 'BY', 'CASE', 'CHECK', 'COLUMN', 'CONSTRAINT', 'CREATE',
  'CROSS', 'DATABASE', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT', 'DROP', 'ELSE', 'END', 'EXEC', 'EXISTS', 'FOR', 'FOREIGN', 'FROM',
  'FUNCTION', 'GROUP', 'HAVING', 'IDENTITY', 'IN', 'INDEX', 'INNER', 'INSERT', 'INTO', 'IS', 'JOIN', 'KEY', 'LEFT', 'LIKE', 'NOT', 'NULL',
  'ON', 'OR', 'ORDER', 'OUTER', 'PRIMARY', 'PROCEDURE', 'REFERENCES', 'RIGHT', 'SCHEMA', 'SELECT', 'SET', 'TABLE', 'THEN', 'TO', 'TOP',
  'TRIGGER', 'UNION', 'UNIQUE', 'UPDATE', 'USE', 'USER', 'VALUES', 'VIEW', 'WHEN', 'WHERE', 'WITH']);

export const tsqlDialect: SqlDialect = {
  id: 'tsql', language: 'mssql', quote: bracket, qualified: tsqlQualified,
  forEditor: (name) => /^[A-Za-z_][A-Za-z0-9_@#$]*$/.test(name) && !TSQL_RESERVED.has(name.toUpperCase()) ? name : bracket(name),
  selectRows: (schema, table, limit) =>
    `SELECT ${limit === null ? '' : `TOP (${Math.max(1, Math.floor(limit))}) `}* FROM ${tsqlQualified(schema, table)};`,
  // sp_helptext prints the source of views, routines and triggers; tables have no stored definition to show.
  definition: (kind, schema, name) => kind === 'table' ? null : `EXEC sp_helptext ${nationalLiteral(tsqlQualified(schema, name))};`,
  routineTemplate: (kind, schema, name) => kind === 'procedure' ? `EXEC ${tsqlQualified(schema, name)};` : `SELECT ${tsqlQualified(schema, name)}();`,
  useSchema: null,
  // Routine bodies avoid ';' so the editor's statement splitter keeps each template whole.
  createTemplate: (kind, schema) => {
    switch (kind) {
      case 'table': return `CREATE TABLE ${tsqlQualified(schema, 'new_table')} (\n  id INT IDENTITY(1,1) NOT NULL PRIMARY KEY\n);`;
      case 'view': return `CREATE VIEW ${tsqlQualified(schema, 'new_view')} AS\nSELECT 1 AS value;`;
      case 'procedure': return `CREATE PROCEDURE ${tsqlQualified(schema, 'new_procedure')}\nAS\nBEGIN\n  SELECT 1\nEND;`;
      case 'function': return `CREATE FUNCTION ${tsqlQualified(schema, 'new_function')}()\nRETURNS INT\nAS\nBEGIN\n  RETURN 1\nEND;`;
    }
  },
  alterTable: (schema, table) => `ALTER TABLE ${tsqlQualified(schema, table)}\n  ADD ${bracket('new_column')} NVARCHAR(255) NULL;`,
  alterColumn: (schema, table, column) => '-- ALTER COLUMN keeps defaults and constraints; indexes on the column may block the change.\n'
    + `ALTER TABLE ${tsqlQualified(schema, table)}\n  ALTER COLUMN ${bracket(column.name)} ${column.type} ${column.nullable === 'NO' ? 'NOT NULL' : 'NULL'};`,
  drop: (target) => {
    switch (target.kind) {
      case 'schema': return `DROP SCHEMA ${bracket(target.schema)};`;
      case 'table': case 'view': case 'procedure': case 'function': case 'trigger':
        return `DROP ${target.kind.toUpperCase()} ${tsqlQualified(target.schema, target.name)};`;
      case 'column': return `ALTER TABLE ${tsqlQualified(target.schema, target.table)} DROP COLUMN ${bracket(target.name)};`;
      // Primary keys and UNIQUE constraints are constraints; other indexes are dropped by name on their table.
      case 'index': return target.primary || target.constraint
        ? `ALTER TABLE ${tsqlQualified(target.schema, target.table)} DROP CONSTRAINT ${bracket(target.name)};`
        : `DROP INDEX ${bracket(target.name)} ON ${tsqlQualified(target.schema, target.table)};`;
      case 'foreignKey': return `ALTER TABLE ${tsqlQualified(target.schema, target.table)} DROP CONSTRAINT ${bracket(target.name)};`;
    }
  },
  script: batchScript, runTarget: batchRunTarget,
};

const influxQuote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const influxQualified = (schema: string, name: string) => `${influxQuote(schema)}.${influxQuote(name)}`;
const influxDialect: SqlDialect = {
  ...mysqlDialect, id: 'influxsql', quote: influxQuote, qualified: influxQualified, forEditor: influxQuote,
  selectRows: (schema, table, limit) => `SELECT * FROM ${influxQualified(schema, table)}${limit === null ? '' : ` LIMIT ${Math.max(1, Math.floor(limit))}`};`,
  definition: () => null, useSchema: null,
};

const oracleDialect: SqlDialect = {
  ...influxDialect, id: 'oracle',
  selectRows: (schema, table, limit) => `SELECT * FROM ${influxQualified(schema, table)}${limit === null ? '' : ` FETCH FIRST ${Math.max(1, Math.floor(limit))} ROWS ONLY`};`,
};

const dialects: Record<string, SqlDialect> = { mysql: mysqlDialect, tsql: tsqlDialect, influxsql: influxDialect, oracle: oracleDialect };

/** The dialect a plugin declares. Plugins without one keep MySQL, the editor's original dialect. */
export const dialectFor = (plugin: ConnectorPlugin | undefined | null): SqlDialect => dialects[plugin?.sqlDialect ?? 'mysql'] ?? mysqlDialect;
