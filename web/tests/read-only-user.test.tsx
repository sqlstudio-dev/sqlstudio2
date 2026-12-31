import { describe, expect, it } from 'vitest';
import { readOnlyUserScript } from '../src/assistant/readOnlyUser';

describe('read-only user SQL', () => {
  it('quotes the PostgreSQL database and leaves future grants optional', () => {
    const sql = readOnlyUserScript('postgresql', 'shop"; --');
    expect(sql.split('\n')[0]).toBe('-- Connect to database "shop""; --" before you run this script.');
    expect(sql).toContain('GRANT CONNECT ON DATABASE "shop""; --" TO ai_reader;');
    expect(sql).toContain('GRANT USAGE ON SCHEMA public TO ai_reader;');
    expect(sql).toContain('GRANT SELECT ON ALL TABLES IN SCHEMA public TO ai_reader;');
    expect(sql).toContain('\n-- ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ai_reader;');
  });

  it.each(['mysql', 'mariadb'] as const)('quotes identifiers and escapes grant patterns on %s', engine => {
    const sql = readOnlyUserScript(engine, 'a`b\\c_%');
    expect(sql).toContain("CREATE USER 'ai_reader'@'%' IDENTIFIED BY '");
    expect(sql).toContain("GRANT SELECT ON `a``b\\\\c\\_\\%`.* TO 'ai_reader'@'%';");
    expect(sql.includes('partial_revokes=ON')).toBe(engine === 'mysql');
    expect(readOnlyUserScript(engine, 'shop`s')).not.toContain('partial_revokes');
  });

  it.each(['postgresql', 'mysql', 'mariadb'] as const)('replaces missing or hidden names on %s', engine => {
    const hidden = ['\n', '\r', '\r\n', '\t', '\0', '\u2028', '\u2029', '\u202e', '\u200b'];
    for (const name of ['', ' ', ...hidden.map(char => `db_%\`"${char}DROP TABLE secret; --`)]) {
      const sql = readOnlyUserScript(engine, name);
      expect(sql).toMatch(/^-- Replace your_database/m);
      expect(sql).not.toContain('DROP');
      expect(sql).toContain(engine === 'postgresql' ? '"your_database"' : '`your\\_database`.*');
    }
  });

  it.each(['mysql', 'mariadb'] as const)('avoids system databases on %s', engine => {
    for (const database of ['MySQL', 'SYS', 'Performance_Schema', 'information_schema']) {
      const sql = readOnlyUserScript(engine, database);
      expect(sql).toContain('GRANT SELECT ON `your\\_database`.*');
      expect(sql).toContain('write _ and % in the name as \\_ and \\%');
    }
    expect(readOnlyUserScript('postgresql', 'sys')).toContain('ON DATABASE "sys"');
  });

  it('generates SQL-safe passwords with all four character classes', () => {
    for (let i = 0; i < 50; i++) {
      const password = readOnlyUserScript('postgresql', 'shop').match(/^CREATE ROLE ai_reader LOGIN PASSWORD '([^']+)';/m)?.[1];
      expect(password).toMatch(/^[a-zA-Z0-9_-]{24}$/);
      for (const group of [/[a-z]/, /[A-Z]/, /[0-9]/, /[-_]/]) expect(password).toMatch(group);
    }
  });
});
