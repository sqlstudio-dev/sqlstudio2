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

export function readOnlyUserScript(engine: Engine, database: string): string {
  // visibleText preserves tabs and line breaks for display. Neither belongs in a generated SQL comment.
  const usable = database.trim() !== '' && !/[\r\n\t]/.test(database) && visibleText(database) === database;
  const name = usable ? database : 'your_database';
  const placeholder = engine === 'postgresql' ? 'your_database' : 'your_database (shown as your\\_database in GRANT)';
  const note = usable ? '' : `-- Replace ${placeholder} with your database name before running this script.\n`;
  const password = generatePassword();
  if (engine === 'postgresql') {
    const identifier = `"${name.replaceAll('"', '""')}"`;
    return `${note}CREATE ROLE ai_reader LOGIN PASSWORD '${password}';
GRANT CONNECT ON DATABASE ${identifier} TO ai_reader;
-- Run the next two lines in database ${identifier}. Repeat them for every schema the assistant may read.
GRANT USAGE ON SCHEMA public TO ai_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ai_reader;
-- Optional: also allow tables that you create later in this schema.
-- ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ai_reader;`;
  }

  const plain = name.replaceAll('`', '``');
  const escaped = plain.replace(/[\\_%]/g, '\\$&');
  const warning = engine === 'mysql' && escaped !== plain
    ? `-- With partial_revokes=ON, use the plain database name \`${plain}\` in the GRANT below.\n`
    : '';
  return `${note}CREATE USER 'ai_reader'@'%' IDENTIFIED BY '${password}';
${warning}GRANT SELECT ON \`${escaped}\`.* TO 'ai_reader'@'%';`;
}
