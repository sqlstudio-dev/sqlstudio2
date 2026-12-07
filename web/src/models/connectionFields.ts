import type { ConnectionInput } from './sql';

export function isFileEngine(type: string): boolean {
  return ['sqlite', 'duckdb', 'access'].includes(type);
}

export function usesToken(type: string): boolean {
  return ['databricks', 'influxdb'].includes(type);
}

export function databaseLabel(type: string): string {
  if (isFileEngine(type)) return 'Database file';
  if (type === 'oracle') return 'Service name';
  if (type === 'databricks') return 'HTTP path';
  if (type === 'redis') return 'Logical database';
  return ['mysql', 'mariadb'].includes(type) ? 'Default schema' : 'Database';
}

/** Why the database field is invalid for this engine, or null. The backend validates the same rule when saving. */
export function databaseProblem(type: string, database: string): string | null {
  const value = database.trim();
  if (type === 'redis' && value && !(/^[0-9]+$/.test(value) && Number(value) <= 65535)) {
    return 'Enter a logical database number from 0 to 65535, or leave it empty for database 0.';
  }
  return null;
}

export function connectionEndpoint(profile: Pick<ConnectionInput, 'type' | 'database' | 'host' | 'port'>): string {
  return isFileEngine(profile.type) ? profile.database : `${profile.host}:${profile.port}`;
}
