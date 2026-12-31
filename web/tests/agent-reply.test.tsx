import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendReply, isSqlFence, looksLikeSql, parseReply, replyStatements } from '../src/assistant/reply';
import { AgentReply } from '../src/components/agents/AgentReply';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('reply formatting', () => {
  it('keeps marker-line fences inside list items, preserves numbering and resumes prose', () => {
    const text = [
      '1. First', '3. ```sql', '   SELECT 3;', '   ```', '5. Last',
      '    - nested', '      - ```sql', '        SELECT 4;', '        ```',
      '```SELECT 1``` returns one row', 'After both lists.', '', '|a|b|', '|--|--|', '|1|2|',
    ].join('\n');
    const apply = vi.fn().mockReturnValue(true);
    const { container } = render(<AgentReply text={text} streaming={false} disabled={false} destination="Totals"
      action={{ kind: 'append-query', dialect: 'mysql', engine: 'sqlite', apply, destination: () => 'Totals', openNew: vi.fn() }} />);
    expect(Array.from(container.querySelectorAll('ol li'), item => item.getAttribute('value'))).toEqual(['1', '3', '5']);
    expect(screen.getByText('nested')).toBeTruthy();
    expect(Array.from(container.querySelectorAll('li pre'), pre => pre.textContent)).toEqual(['SELECT 3;', 'SELECT 4;']);
    fireEvent.click(screen.getByRole('button', { name: /Add to Totals.*SELECT 4/ }));
    expect(apply).toHaveBeenCalledWith('SELECT 4;');
    expect(container.querySelector('p')?.textContent).toContain('returns one row\nAfter both lists.');
    expect(screen.getAllByRole('cell').map(cell => cell.textContent)).toEqual(['1', '2']);
  });

  it('keeps all ten list numbers and removes only the fence indentation from displayed and inserted SQL', () => {
    const apply = vi.fn().mockReturnValue(true);
    const numbers = Array.from({ length: 10 }, (_, index) => index + 1);
    const text = numbers.map(n => [
      n + '. Query ' + n, '', '     ```sql', '     SELECT', '       ' + n + ' AS n;', '     ```',
    ].join('\n')).join('\n\n');
    const { container } = render(<AgentReply text={text} streaming={false} disabled={false}
      action={{ kind: 'console-input', dialect: 'mysql', engine: 'mysql', apply }} />);
    expect(Array.from(container.querySelectorAll('ol'), list => list.start)).toEqual(numbers);
    const statements = numbers.map(n => 'SELECT\n  ' + n + ' AS n;');
    expect(Array.from(container.querySelectorAll('pre'), block => block.textContent)).toEqual(statements);
    const buttons = screen.getAllByRole('button', { name: /Put in console input/ });
    expect(buttons).toHaveLength(10);
    fireEvent.click(buttons[9]);
    expect(apply).toHaveBeenCalledWith(statements[9]);
  });

  it('resumes numbering after prose and de-indents an unfinished fence without losing less-indented code', () => {
    const text = '3) First\n4) Next\nExplanation\n5) Last\n    ~~~sql\r\n    SELECT\r\n  42;';
    const { container } = render(<AgentReply text={text} streaming disabled={false} />);
    expect(Array.from(container.querySelectorAll('ol'), list => list.start)).toEqual([3, 5]);
    expect(screen.getByText('Explanation').tagName).toBe('P');
    expect(container.querySelector('pre')?.textContent).toBe('SELECT\r\n42;');
  });

  it('renders four ATX levels below the panel, preserving inline markup, escapes and literal hashes', () => {
    const text = [
      '# **Plan** #', '## Check `db`', '### Step\u202E', '#### C#', '##### Literal', '#no-space',
      '```sql', '# SQL comment', '```',
    ].join('\n');
    const { container } = render(<AgentReply text={text} streaming={false} disabled={false} />);
    expect(screen.getAllByRole('heading').map(node => [node.tagName, node.textContent])).toEqual([
      ['H3', 'Plan'], ['H4', 'Check db'], ['H5', 'Step⟦U+202E⟧'], ['H6', 'C#'],
    ]);
    expect(container.querySelector('h3 strong')?.textContent).toBe('Plan');
    expect(container.querySelector('h4 code')?.textContent).toBe('db');
    expect(container.querySelector('p')?.textContent).toBe('##### Literal\n#no-space');
    expect(container.querySelector('pre')?.textContent).toBe('# SQL comment');
  });

  it('keeps the outline continuous when the reply starts deep or skips levels', () => {
    render(<AgentReply text={'## Start\n#### Detail\n### More\n## Next\n# End'} streaming={false} disabled={false} />);
    expect(screen.getAllByRole('heading').map(node => node.tagName)).toEqual(['H3', 'H4', 'H4', 'H3', 'H3']);
  });

  it('keeps fenced text literal through an incomplete or shorter closing fence', () => {
    const partial = 'Intro\n\n````sql\r\n**raw**\r\n```\r\n| a | b |';
    const intro = { kind: 'paragraph', text: 'Intro' };
    const code = { kind: 'code', info: 'sql', text: '**raw**\r\n```\r\n| a | b |' };
    expect(parseReply(partial)).toEqual([intro, { ...code, closed: false }]);
    expect(parseReply(partial + '\n````\nEnd')).toEqual([intro, { ...code, closed: true }, { kind: 'paragraph', text: 'End' }]);
    expect(parseReply('~~~\nSELECT 1;\n~~~')).toEqual([{ kind: 'code', info: '', text: 'SELECT 1;', closed: true }]);
  });

  it('keeps malformed tables readable, including partial rows while streaming', () => {
    for (const text of ['A | B\n--- |', '| A | B |\n| --- | oops |', 'A|B\n---|---|---']) {
      expect(parseReply(text)).toEqual([{ kind: 'paragraph', text }]);
    }
    const header = 'A | B\n:--- | ---:\n';
    expect(parseReply(header + '| part')).toEqual([
      { kind: 'table', header: ['A', 'B'], rows: [] }, { kind: 'paragraph', text: '| part' },
    ]);
    expect(parseReply(header + '| part\\|two | `a|b` |')).toEqual([
      { kind: 'table', header: ['A', 'B'], rows: [['part|two', '`a|b`']] },
    ]);
  });

  it('renders only the supported elements, with exact numbers and visible escapes everywhere', () => {
    const html = '<script>alert(1)</script><img src=x> [url](https://example.com) ![image](bad)';
    const text = [
      html, 'Line **two** `x\u200b`', '', '- one', '- two', '1. a', '2. b', '',
      '| A\u202E | B |', '| --- | --- |', '| 00012345678901234567.000 | **a\u200B** |', '',
      '```sql', 'SELECT \u202e1;', '```',
    ].join('\n');
    const { container } = render(<AgentReply text={text} streaming={false} disabled={false} />);
    expect(container.querySelector('a,img,script,button')).toBeNull();
    expect(container.querySelector('p')?.textContent).toBe(html + '\nLine two x⟦U+200B⟧');
    expect(container.querySelector('strong')?.textContent).toBe('two');
    expect(container.querySelector('code')?.textContent).toBe('x⟦U+200B⟧');
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
    expect(container.querySelectorAll('ol li')).toHaveLength(2);
    expect(screen.getByRole('columnheader', { name: 'A⟦U+202E⟧' })).toBeTruthy();
    expect(screen.getAllByRole('cell').map(cell => cell.textContent)).toEqual(['00012345678901234567.000', 'a⟦U+200B⟧']);
    expect(container.querySelector('pre')?.textContent).toBe('SELECT ⟦U+202E⟧1;');
  });

  it('handles large unmatched markers, many table candidates and an unfinished fence', () => {
    const text = '*'.repeat(65000) + '\n' + 'a|b\n'.repeat(20000) + '```sql\n' + 'x'.repeat(100000);
    const blocks = parseReply(text);
    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toEqual({ kind: 'code', info: 'sql', text: 'x'.repeat(100000), closed: false });
  });

  it('displays the cut block without actions and keeps later complete SQL actionable across repeated cuts', () => {
    let tail = { text: 'Intro\n- ~~~~sql\n' };
    for (let i = 0; i < 20; i++) tail = appendReply(tail, 'x'.repeat(4000) + '\n');
    tail = appendReply(tail, '~~~\nDELETE FROM orders;\n~~~~\nAfter the example\n```sql\nSELECT 2;\n```');
    expect(tail.text.length).toBeLessThanOrEqual(65536);
    const { container } = render(<AgentReply {...tail} streaming={false} disabled={false}
      action={{ kind: 'console-input', dialect: 'mysql', engine: 'mysql', apply: vi.fn() }} />);
    expect(container.querySelector('pre')?.textContent).toContain('~~~\nDELETE FROM orders;');
    expect(screen.getByText('After the example').tagName).toBe('P');
    expect(screen.getByRole('button').getAttribute('aria-label')).toContain('SELECT 2;');
  });

  it('keeps the closing fence on its own line when the cut falls exactly on the previous newline', () => {
    const tail = appendReply({ text: '```sql\nSELECT 1;' }, '\n```\n' + 'x'.repeat(65531));
    expect(parseReply(tail.text, tail.continuedFence).at(-1)).toEqual({ kind: 'paragraph', text: 'x'.repeat(65531) });
  });
});

describe('SQL in replies', () => {
  it.each(['postgresql', 'sqlite'])('never detaches commented SQL on %s using the fallback dialect', engine => {
    for (const sql of [
      'SELECT 1; --cleanup; DROP TABLE t;\nSELECT 2;',
      '--DELETE FROM a; DELETE FROM b;\nSELECT 1;',
      '/* a /* b */ DELETE FROM t; */ SELECT 1; SELECT 2;',
      'SELECT 1; # possible operator;\nSELECT 2;',
    ]) expect(replyStatements(sql, 'mysql', engine)).toEqual([sql]);
    expect(replyStatements('SELECT 1; -- next\nSELECT 2;', 'mysql', engine)).toEqual(['SELECT 1;', '-- next\nSELECT 2;']);
  });

  it('keeps surrogate pairs intact when cutting a long line', () => {
    const tail = appendReply({ text: '' }, '😀'.repeat(40000));
    expect(tail.text).toBe('…' + '😀'.repeat(32767));
  });

  it('keeps SQL inside Unicode dollar quotes together', () => {
    const sql = 'SELECT $ż$a; DELETE FROM t; $ż$; SELECT 2;';
    expect(replyStatements(sql, 'mysql', 'postgresql')).toEqual([sql]);
  });

  it.each(['mysql', 'mariadb'])('keeps inline END REPEAT together on %s', engine => {
    const sql = 'CREATE PROCEDURE p() REPEAT DELETE FROM a; DELETE FROM b; UNTIL 1 END REPEAT;';
    expect(replyStatements(sql, 'mysql', engine)).toEqual([sql]);
  });

  it('keeps compound bodies and empty statement boundaries intact', () => {
    for (const sql of [
      'SELECT 1; --cleanup; DELETE FROM t;\nSELECT 2;',
      'BEGIN NOT ATOMIC DELETE FROM a; DELETE FROM b; END;',
      'CREATE TRIGGER t BEFORE UPDATE ON a FOR EACH ROW IF NEW.x THEN DELETE FROM b; END IF;',
      'IF flag THEN SELECT 1; /* branch */ ELSE SELECT 2;',
      'IF flag THEN SELECT 1;\n-- branch\nELSIF flag2 THEN SELECT 2;',
      'SELECT 1;; SELECT 2;', 'SELECT 1; /* keep this */ ; SELECT 2;',
    ]) expect(replyStatements(sql, 'mysql', 'mariadb')).toEqual([sql]);
    for (const sql of ['CREATE PACKAGE p AS PROCEDURE a; PROCEDURE b; END p;',
      'CREATE OR REPLACE TYPE BODY t AS MEMBER PROCEDURE a; MEMBER PROCEDURE b;']) {
      expect(replyStatements(sql, 'oracle', 'oracle')).toEqual([sql]);
    }
    expect(replyStatements('SELECT 1; # note\nSELECT 2;', 'mysql', 'mariadb')).toEqual(['SELECT 1;', '# note\nSELECT 2;']);
  });

  it('limits buttons to 50 and shortens the accessible name without shortening the inserted SQL', () => {
    const sql = 'SELECT 1;\n'.repeat(50) + 'SELECT 51;';
    expect(replyStatements('SELECT 1;\n'.repeat(50), 'mysql', 'mysql')).toHaveLength(50);
    const batches = 'SELECT 1;\nGO\n'.repeat(51);
    expect(replyStatements(batches, 'tsql', 'sqlserver')).toEqual([batches]);
    const apply = vi.fn().mockReturnValue(true);
    const { container } = render(<AgentReply text={'```sql\n' + sql + '\n```'} streaming={false} disabled={false}
      action={{ kind: 'console-input', dialect: 'mysql', engine: 'mysql', apply }} />);
    const button = screen.getByRole('button');
    const label = button.getAttribute('aria-label')!;
    expect(label).toMatch(/^Put in console input — SELECT 1;[\s\S]*…$/);
    expect(label.length).toBeLessThanOrEqual('Put in console input — '.length + 80);
    expect(container.querySelector('pre')?.textContent).toBe(sql);
    fireEvent.click(button);
    expect(apply).toHaveBeenCalledWith(sql);
  });

  it('keeps each leading comment, literal and terminator with its statement', () => {
    const statements = ['-- first;\nSHOW TABLES FROM x;', '/* second; */\nSHOW FULL TABLES;', "# last;\nSELECT ';' AS `a;b`;"];
    expect(replyStatements(statements.join('\n\n'), 'mysql', 'mysql')).toEqual(statements);
    expect(replyStatements('SELECT 1;\r\n-- next\r\nSELECT 2;', 'mysql', 'mysql')).toEqual(['SELECT 1;', '-- next\r\nSELECT 2;']);
    expect(replyStatements('SELECT 1; SELECT 2; -- end', 'mysql', 'mysql')).toEqual(['SELECT 1;', 'SELECT 2; -- end']);
  });

  it('uses the tab dialect and keeps unsafe splits and repeated batches whole', () => {
    const tsql = "SELECT ';'; SELECT 2;\nGO\n-- next\nSELECT [;];";
    expect(replyStatements(tsql, 'tsql', 'sqlserver')).toEqual(["SELECT ';'; SELECT 2;", '-- next\nSELECT [;];']);
    expect(replyStatements('SELECT 1;\nGO 9999999999', 'tsql', 'sqlserver')).toEqual(['SELECT 1;\nGO 9999999999']);
    const commented = 'SELECT 1;\nGO -- keep this comment\nSELECT 2;';
    expect(replyStatements(commented, 'tsql', 'sqlserver')).toEqual([commented]);
    for (const sql of ["SELECT 1; SELECT 'unfinished", 'SELECT 1; /* unfinished', 'SELECT $$a;b$$; SELECT 2;',
      'DELIMITER //\nSELECT 1//\nSELECT 2//', 'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END; SELECT 3;']) {
      expect(replyStatements(sql, 'mysql', 'mysql')).toEqual([sql]);
    }
  });

  it('recognizes unlabelled SQL by unmistakable statement starts and clean boundaries', () => {
    for (const text of ['SELECT 1;', '-- note\n/* x */ with a as (select 1) select * from a', 'SHOW TABLES;\nSELECT 2;',
      'SELECT count(*)\nFROM t', 'SELECT name FROM users', 'SELECT 1 -- the first', "SELECT 'it\\'s the end'", 'INSERT INTO t (a) VALUES (1)',
      "UPDATE t SET a = 'the end' WHERE id = ?", 'DELETE FROM `orders`;', 'DELETE FROM t WHERE id = 1', 'CREATE TABLE t (a int)', 'ALTER VIEW v AS SELECT 1',
      'DROP INDEX i ON t', 'SHOW CREATE TABLE t', 'DESCRIBE orders', 'desc shop.orders;', 'EXPLAIN SELECT 1'])
      expect(looksLikeSql(text, 'mysql'), text).toBe(true);
    for (const text of ['', '-- only a comment', 'id | name', 'npm install', 'SELECT 1;\nnpm install;', "SELECT 'open", 'SELECT (1',
      'Update on orders  (cost=0.00..1.00)', 'set -e', 'select: 1', 'EXEC sp_who;']) expect(looksLikeSql(text, 'mysql'), text).toBe(false);
    // Query plans, code and plain sentences that start with a SQL keyword.
    for (const text of ['Merge Join  (cost=0.56..1.23 rows=1 width=4)\n  ->  Index Scan using a on b', 'Merge Append  (cost=0.1..2 rows=1 width=4)',
      'Merge Join\n  Merge Cond: (a.id = b.id)', 'Values Scan on "*VALUES*"  (cost=0.00..0.03 rows=2 width=4)', 'Delete on orders', 'Insert on orders',
      "with open('x') as f:\n    print(f.read())", 'use std::io;', 'set FOO=bar', 'set NODE_ENV=production', 'call build.bat',
      'Update the config file and restart', 'Show me the orders', 'Show orders', 'Select a row and press Enter', 'Select File then Open',
      'Delete from the table', 'Create a new table', 'Merge branches using git', 'Explain why', 'commit changes'])
      for (const dialect of ['mysql', 'tsql', 'oracle', 'influxsql'] as const) expect(looksLikeSql(text, dialect), `${dialect}: ${text}`).toBe(false);
    expect(looksLikeSql('SELECT [the order] FROM t\nGO\nSELECT 2', 'tsql')).toBe(true);
  });

  it('offers unlabelled SQL per statement, but not a block whose opening was cut off', () => {
    const action = { kind: 'console-input' as const, dialect: 'mysql' as const, engine: 'mysql', apply: vi.fn() };
    const view = render(<AgentReply text={'```\nSELECT 1;\nSELECT 2;\n```'} streaming={false} disabled={false} action={action} />);
    expect(screen.getAllByRole('button')).toHaveLength(2);
    view.rerender(<AgentReply text={'SELECT 1;\n```\nEnd'} continuedFence="```" streaming={false} disabled={false} action={action} />);
    expect(screen.getByText('SELECT 1;').tagName).toBe('PRE');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('only offers actions for marked SQL and warns before inserting original hidden characters', () => {
    for (const name of ['SQL', 'mysql', 'postgresql', 'sqlite', 'duckdb', 'tsql']) expect(isSqlFence(name)).toBe(true);
    vi.useFakeTimers();
    const apply = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const sql = "SELECT '\u202Ex';";
    const text = ['```', 'id | name', '```', '```python', 'SELECT 1;', '```', '```MySQL', sql, '```'].join('\n');
    render(<AgentReply text={text} streaming={false} disabled={false} action={{ kind: 'console-input', dialect: 'mysql', engine: 'mysql', apply }} />);
    const button = screen.getByRole('button');
    expect(button.title).toBe('Put in console input');
    expect(button.textContent).toBe('');
    expect(button.querySelector('.lucide-arrow-left-to-line')).toBeTruthy();
    expect(button.getAttribute('aria-label')).toContain("SELECT '⟦U+202E⟧x';");
    expect(screen.getByText(/Hidden characters/)).toBeTruthy();
    fireEvent.click(button);
    expect(screen.getByRole('alert').textContent).toContain('Could not insert');
    fireEvent.click(button);
    expect(apply).toHaveBeenLastCalledWith(sql);
    expect(screen.getByRole('status').textContent).toBe('Added to console.');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: /Put in console input.*SELECT/ })).toBe(button);
    act(() => vi.advanceTimersByTime(1799));
    expect(button.querySelector('.lucide-check')).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(button.querySelector('.lucide-arrow-left-to-line')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('');
  });
});
