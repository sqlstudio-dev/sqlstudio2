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

import { sqlApi } from '../api/sqlApi';
import type { SqlExecution, SqlExecutionResponse, SqlSession, SqlSingleResult } from '../models/sql';
import type { SqlWorkspaceAction } from '../reducers/sqlWorkspaceReducer';

type Dispatch = (action: SqlWorkspaceAction) => void;

export interface ExecutionRequest {
  documentId: string;
  /** Statements sent one at a time, in order; the backend runs one statement per request. */
  statements: string[];
  /** The SQL shown for this run. */
  sql: string;
}

const singleResults = (response: Exclude<SqlExecutionResponse, { type: 'error' }>): SqlSingleResult[] =>
  response.type === 'batch' ? response.results : [response];

/**
 * Runs statements on the workspace's own session and records one execution for them in the document. Stops at the
 * first failure (keeping what earlier statements returned) and between statements once `cancelled()` is true.
 * Returns the statements that succeeded.
 */
export async function executeStatements(session: SqlSession, request: ExecutionRequest, dispatch: Dispatch,
  cancelled: () => boolean = () => false): Promise<string[]> {
  const statements = request.statements.map((statement) => statement.trim()).filter(Boolean);
  if (!statements.length) return [];
  const started = Date.now();
  const id = crypto.randomUUID();
  const pending: SqlExecution = { id, sql: request.sql, startedAt: new Date(started).toISOString(), status: 'pending' };
  const finish = (execution: Partial<SqlExecution>, failed: boolean) => dispatch({
    type: failed ? 'EXECUTE_SQL_FAILURE' : 'EXECUTE_SQL_SUCCESS', documentId: request.documentId, id,
    execution: { ...pending, finishedAt: new Date().toISOString(), ...execution } as SqlExecution,
  });
  dispatch({ type: 'EXECUTE_SQL_REQUEST', documentId: request.documentId, execution: pending });

  const results: SqlSingleResult[] = [];
  const succeeded: string[] = [];
  const prefix = (index: number) => statements.length > 1 ? `Statement ${index + 1} of ${statements.length}: ` : '';
  for (const [index, statement] of statements.entries()) {
    if (index > 0 && cancelled()) {
      finish({ status: 'error', partialResults: results, error: { message: `Cancelled before statement ${index + 1} of ${statements.length}.`, executionTimeMs: Date.now() - started } }, true);
      return succeeded;
    }
    let response: SqlExecutionResponse;
    try { response = await sqlApi.execute(session.sessionId, statement); }
    catch (error) {
      finish({ status: 'error', partialResults: results, error: {
        message: prefix(index) + (error instanceof Error ? error.message : 'SQL execution failed.'), executionTimeMs: Date.now() - started,
      } }, true);
      return succeeded;
    }
    if (response.type === 'error') {
      finish({ status: 'error', partialResults: [...results, ...(response.partialResults ?? [])],
        error: { ...response.error, message: prefix(index) + response.error.message } }, true);
      return succeeded;
    }
    if (statements.length === 1) { finish({ status: 'success', result: response }, false); return [statement]; }
    results.push(...singleResults(response));
    succeeded.push(statement);
  }
  finish({ status: 'success', result: { type: 'batch', results, executionTimeMs: Date.now() - started } }, false);
  return succeeded;
}

export async function closeSqlSession(session: SqlSession): Promise<void> {
  await sqlApi.closeSession(session.sessionId).catch(() => undefined);
}
