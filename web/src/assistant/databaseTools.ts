import { apiFetch } from '../api/apiRuntime';
import { connectionEndpoint, isFileEngine } from '../models/connectionFields';
import type { ConnectionProfile } from '../models/sql';
import { encodedSize, toolLimits, type DatabaseTool, type JsonObject, type JsonValue } from './tools';

export const notShared = { error: 'not_shared', message: 'Turn on AI agent sharing for this connection to allow database reads.' };
const failed = { error: 'database_error', message: 'The database request failed.' };
const tooLarge = { error: 'too_large', message: 'Even one entry is too large to share. Select fewer columns or shorter values, or narrow the schema request.' };
/** The answer for a result the page's measure accepted and the helper still refused. */
export const rejectedAsTooLarge = { error: 'too_large', message: 'The result is too large to share. Select fewer columns or rows, or narrow the request.' };
export const reopenTab = { error: 'connection_changed', message: 'The saved connection was edited after this tab was opened. Reopen the tab to let the assistant read it.' };

/** Whether a tab's opening snapshot and the saved profile still name the same server, database and login. */
export function sameEndpoint(tab: ConnectionProfile, saved: ConnectionProfile): boolean {
  const key = (profile: ConnectionProfile) => JSON.stringify([profile.type, profile.host, profile.port, profile.username,
    profile.database, profile.tls?.caFile ?? null, Object.entries(profile.parameters ?? {}).sort()]);
  return key(tab) === key(saved);
}

/** Endpoint and login as the sharing dialog shows them. */
export const endpointText = (profile: Pick<ConnectionProfile, 'type' | 'database' | 'host' | 'port' | 'username'>,
  username = profile.username) => `${connectionEndpoint(profile)}${username ? ` as ${username}` : ''}`;

/**
 * Where the agent's unqualified names resolve, mirroring the backend: MySQL and MariaDB open the tab's default schema,
 * PostgreSQL the profile's database, and a file database its main schema. Null when the server chooses.
 */
export function databaseUsed(profile: ConnectionProfile, defaultSchema: string | null): string | null {
  if (profile.type === 'mysql' || profile.type === 'mariadb') return defaultSchema || profile.database || null;
  return isFileEngine(profile.type) ? 'main' : profile.database || null;
}

function object(value: JsonValue): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keep the longest complete prefix that fits the helper's ASCII-escaped JSON budget, including the truncation fields. */
function fit(count: number, prefix: (length: number) => JsonObject): JsonObject {
  let low = 0, high = count;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (encodedSize(prefix(mid)) <= toolLimits.resultBytes) low = mid;
    else high = mid - 1;
  }
  return low ? prefix(low) : tooLarge;
}

export function boundedDatabaseResult(data: JsonObject): JsonObject {
  if (encodedSize(data) <= toolLimits.resultBytes) return data;
  const { rows, schemas, columns } = data;
  const cut = { truncated: true, truncated_reason: 'bytes' };
  if (Array.isArray(rows)) {
    return fit(rows.length, count => ({ ...data, rows: rows.slice(0, count), row_count: count, ...cut }));
  }
  if (Array.isArray(schemas)) {
    // One schema may itself exceed the budget. Count tables across schemas, keeping their grouping.
    const groups: { name: string; tables: JsonValue[] }[] = [];
    let total = 0;
    for (const schema of schemas) {
      if (!object(schema) || typeof schema.name !== 'string' || !Array.isArray(schema.tables)) return failed;
      groups.push({ name: schema.name, tables: schema.tables });
      total += schema.tables.length;
    }
    return fit(total, count => {
      const kept = [];
      let remaining = count;
      for (const group of groups) {
        if (remaining <= 0) break;
        kept.push({ name: group.name, tables: group.tables.slice(0, remaining) });
        remaining -= group.tables.length;
      }
      return { ...data, schemas: kept, object_count: count, ...cut };
    });
  }
  if (Array.isArray(columns)) return fit(columns.length, count => ({ ...data, columns: columns.slice(0, count), ...cut }));
  return tooLarge;
}

/** What the user allowed and where the tab reads from; the agent supplies none of it. */
export interface ReadScope { id: string; grant: string; defaultSchema: string | null; database: string | null }

/** Only the page knows the saved profile id and supplies the launch credential through apiFetch. */
export async function databaseRead({ id, grant, defaultSchema, database }: ReadScope, tool: DatabaseTool, input: JsonObject,
  signal: AbortSignal): Promise<JsonObject> {
  const used: JsonObject = database ? { database } : {};
  const operation = tool === 'run_query' ? 'query' : 'schema';
  try {
    const response = await apiFetch(`/api/agent/connections/${encodeURIComponent(id)}/${operation}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ ...input, assistant_id: grant, ...(defaultSchema && { default_schema: defaultSchema }) }),
    });
    if (response.status === 403) return notShared;
    const data: JsonValue = await response.json();
    if (!object(data)) return failed;
    if (response.status === 422 && typeof data.detail === 'string') return { error: 'database_error', message: data.detail, ...used };
    if (!response.ok) return failed;
    // Forward only tool output, never HTTP or connection metadata.
    if (tool === 'run_query' && Array.isArray(data.rows) && Array.isArray(data.columns)) {
      return boundedDatabaseResult({ ...used, columns: data.columns, rows: data.rows, row_count: data.rows.length, truncated: data.truncated,
        ...(data.truncated_reason && { truncated_reason: data.truncated_reason }),
        ...(data.cells_truncated && { cells_truncated: data.cells_truncated }) });
    }
    if (tool === 'inspect_schema') {
      if (Array.isArray(data.schemas)) return boundedDatabaseResult({ ...used, schemas: data.schemas, object_count: data.object_count, truncated: data.truncated });
      if (Array.isArray(data.columns)) return boundedDatabaseResult({ ...used, schema: data.schema, table: data.table, kind: data.kind,
        columns: data.columns, primary_key: data.primary_key, truncated: data.truncated });
    }
    return failed;
  } catch {
    return failed; // Transport errors can quote the URL. The owner handles cancellation.
  }
}
