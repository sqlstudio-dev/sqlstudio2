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

export type SqlExecutionStatus = 'pending' | 'success' | 'error';
export type SqlCell = string | number | boolean | null | { binary: true; size: number };
export type SqlColumnKind = 'timestamp' | 'date' | 'time' | 'number' | 'boolean' | 'string' | 'binary' | 'other';

export interface SqlColumn { name: string; type?: string; kind?: SqlColumnKind }
export interface SqlResultSet {
  type: 'resultset'; columns: SqlColumn[]; rows: SqlCell[][]; returnedRows: number;
  truncated: boolean; executionTimeMs: number; warningCount: number;
  /** Rows the statement produced, including those beyond the row limit that were read but not sent. */
  totalRows?: number;
}
export interface SqlCommandResult {
  type: 'command'; affectedRows: number; executionTimeMs: number; warningCount: number; message?: string;
}
export interface SqlError { message: string; code?: number | string | null; sqlState?: string | null; executionTimeMs: number }
export interface SqlExecution {
  id: string; sql: string; startedAt: string; finishedAt?: string; status: SqlExecutionStatus;
  result?: SqlResult; error?: SqlError; partialResults?: SqlSingleResult[];
}
export interface SqlSession {
  sessionId: string; connectionId: string; name: string; database?: string | null; host: string; port: number;
  username: string; type: string;
}
export interface ConnectionProfile {
  parameters?: Record<string, string>;
  tls?: { caFile: string } | null;
  id: string; name: string; type: string; host: string; port: number; username: string; database: string;
  default: boolean; lastConnected: number | null; options: Record<string, string | number | boolean>;
  /** Sharing with the assistant defaults to 'none' for older profiles. */
  assistantAccess?: McpAccess; assistantId?: string; assistantUsername?: string;
  mcpAccess?: McpAccess; mcpLabel?: string; mcpId?: string; mcpUsername?: string;
  /** Whether the system keychain holds a password for the grant. Missing in older profiles: unknown. */
  assistantPasswordSaved?: boolean; mcpPasswordSaved?: boolean;
}
export type McpAccess = 'none' | 'read' | 'write';
/** The endpoint the dialog showed; the backend refuses a grant (409) if the connection changed since. */
export interface McpExpectedEndpoint { host: string; port: number; username: string; database: string; tls: { caFile: string } | null; parameters: Record<string, string> }
export interface McpAccessInput {
  target: 'assistant' | 'mcp'; label?: string; access: McpAccess; username?: string; password?: string; expected?: McpExpectedEndpoint;
  /** For an existing grant saved without a new password: true carries its saved password over, false drops it. */
  keepPassword?: boolean;
}
export interface ConnectionInput {
  parameters?: Record<string, string>;
  name: string; type: string; host: string; port: number; username: string; database: string;
  tls?: { caFile: string } | null;
}
export type LiveQueryMode = 'none' | 'polling' | 'streaming';
export interface VisualizationCapabilities {
  timeSeries: boolean; supportedLiveModes: LiveQueryMode[]; serverSideAggregation: boolean; timeBucketing: boolean;
  incrementalQueries: boolean; latestValueQueries: boolean; queryCancellation: boolean;
}
export const noVisualizationCapabilities: VisualizationCapabilities = {
  timeSeries: true, supportedLiveModes: [], serverSideAggregation: false, timeBucketing: false,
  incrementalQueries: false, latestValueQueries: false, queryCancellation: false,
};
export interface ConnectorPlugin {
  parameters?: { key: string; label: string; minimum: number | null; maximum: number | null; choices: string[] }[];
  tlsMode?: 'configurable' | 'always' | 'unavailable';
  id: string; name: string; defaultPort: number; watermark: string; driver: string; aliases: string[]; available: boolean;
  unavailableReason: string | null; capabilities?: VisualizationCapabilities;
  /** The backend can list schemas and objects for this engine (POST /api/sessions/{id}/metadata). */
  schemaBrowser?: boolean;
  exportPage?: string | null;
  /** The plugin declares data types and generates DDL for the Create Table designer. */
  tableDesigner?: boolean;
  /** Dialect of the SQL the editor generates for this engine; null when it has none. */
  sqlDialect?: 'mysql' | 'tsql' | 'influxsql' | 'oracle' | null;
  /** The migration wizard can use this engine as a source or target. */
  migration?: boolean;
  /** Sessions accept SQL text. False for engines such as Redis, which get no SQL editor, console or schema actions. */
  sql?: boolean;
  /** The engine is browsed by key (POST /api/sessions/{id}/keyspace/scan). */
  keyspace?: boolean;
}
export type TimeSeriesAggregation = 'avg' | 'sum' | 'min' | 'max' | 'count';
export interface TimeSeriesQueryRequest {
  sql: string; timeColumn: string; valueColumns?: string[]; groupColumn?: string | null; aggregation?: TimeSeriesAggregation;
  intervalSeconds?: number | null; since?: string | null; until?: string | null; sinceExclusive?: boolean; limit?: number | null;
}
export interface TimeSeriesQueryResponse { sql: string; result: SqlExecutionResponse }
export interface ConnectionImportResult { imported: number; duplicates: number; skipped: number; connections: ConnectionProfile[] }
export type SqlSingleResult = SqlResultSet | SqlCommandResult;
export type SqlResult = SqlSingleResult | { type: 'batch'; results: SqlSingleResult[]; executionTimeMs: number };
export type SqlExecutionResponse = SqlResult | { type: 'error'; error: SqlError; partialResults?: SqlSingleResult[] };
