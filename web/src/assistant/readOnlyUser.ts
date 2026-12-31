import { visibleText } from './visibleText';

type Engine = 'postgresql' | 'mysql' | 'mariadb';

export function readOnlyUserEngine(type: string): Engine | null {
  const engine = type.toLowerCase();
  if (engine === 'postgres') return 'postgresql';
  return engine === 'postgresql' || engine === 'mysql' || engine === 'mariadb' ? engine : null;
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function generatePassword(): string {
  // Six random bits select each character uniformly. Retry the whole password if a class is missing.
  const bytes = new Uint8Array(24);
  for (;;) {
    crypto.getRandomValues(bytes);
    const password = Array.from(bytes, byte => alphabet[byte & 63]).join('');
    if (/[A-Z]/.test(password) && /[a-z]/.test(password) && /[0-9]/.test(password) && /[-_]/.test(password)) {
      return password;
    }
  }
}

const mysqlSystemDatabases = new Set(['mysql', 'sys', 'performance_schema', 'information_schema']);

export function readOnlyUserScript(engine: Engine, database: string): string {
  // visibleText preserves tabs and line breaks for display. Neither belongs in a generated SQL comment.
  const usable = database.trim() !== '' && !/[\r\n\t]/.test(database) && visibleText(database) === database
    && (engine === 'postgresql' || !mysqlSystemDatabases.has(database.toLowerCase()));
  const name = usable ? database : 'your_database';
  const password = generatePassword();
  if (engine === 'postgresql') {
    const identifier = `"${name.replaceAll('"', '""')}"`;
    const note = usable ? '' : '-- Replace your_database with your database name.\n';
    return `-- Connect to database ${identifier} before you run this script.
${note}CREATE ROLE ai_reader LOGIN PASSWORD '${password}';
GRANT CONNECT ON DATABASE ${identifier} TO ai_reader;
-- Repeat the next two lines for every schema the assistant may read.
GRANT USAGE ON SCHEMA public TO ai_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ai_reader;
-- Optional: grant access to future tables created by the current role only.
-- For another owner, add FOR ROLE owner_name before IN SCHEMA.
-- ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ai_reader;`;
  }

  const note = usable ? '' : `-- Replace your_database (your\\_database in GRANT) with your database name.
-- In GRANT, write _ and % in the name as \\_ and \\%.
`;
  const plain = name.replaceAll('`', '``');
  const escaped = plain.replace(/[\\_%]/g, '\\$&');
  const warning = engine === 'mysql' && escaped !== plain
    ? `-- With partial_revokes=ON, use the plain database name \`${plain}\` in the GRANT below.\n`
    : '';
  return `${note}CREATE USER 'ai_reader'@'%' IDENTIFIED BY '${password}';
${warning}GRANT SELECT ON \`${escaped}\`.* TO 'ai_reader'@'%';`;
}
