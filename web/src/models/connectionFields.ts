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
  return ['mysql', 'mariadb'].includes(type) ? 'Default schema' : 'Database';
}

export function connectionEndpoint(profile: Pick<ConnectionInput, 'type' | 'database' | 'host' | 'port'>): string {
  return isFileEngine(profile.type) ? profile.database : `${profile.host}:${profile.port}`;
}
