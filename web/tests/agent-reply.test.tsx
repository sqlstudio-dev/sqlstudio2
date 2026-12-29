import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSqlFence, parseReply, replyStatements } from '../src/assistant/reply';
import { AgentReply } from '../src/components/agents/AgentReply';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('reply formatting', () => {
  it('keeps all ten list numbers and removes only the fence indentation from displayed and inserted SQL', () => {
    const apply = vi.fn().mockReturnValue(true);
    const numbers = Array.from({ length: 10 }, (_, index) => index + 1);
    const text = numbers.map(n => [
      n + '. Query ' + n, '', '     ```sql', '     SELECT', '       ' + n + ' AS n;', '     ```',
    ].join('\n')).join('\n\n');
    const { container } = render(<AgentReply text={text} streaming={false} disabled={false}
      action={{ kind: 'console-input', dialect: 'mysql', apply }} />);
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
    const blocks = [
      { kind: 'paragraph', text: 'Intro' },
      { kind: 'code', info: 'sql', text: '**raw**\r\n```\r\n| a | b |' },
    ];
    expect(parseReply(partial)).toEqual(blocks);
    expect(parseReply(partial + '\n````\nEnd')).toEqual([...blocks, { kind: 'paragraph', text: 'End' }]);
    expect(parseReply('~~~\nSELECT 1;\n~~~')).toEqual([{ kind: 'code', info: '', text: 'SELECT 1;' }]);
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
    expect(blocks[1]).toEqual({ kind: 'code', info: 'sql', text: 'x'.repeat(100000) });
  });
});

describe('SQL in replies', () => {
  it('keeps each leading comment, literal and terminator with its statement', () => {
    const statements = ['-- first;\nSHOW TABLES FROM x;', '/* second; */\nSHOW FULL TABLES;', "# last;\nSELECT ';' AS `a;b`;"];
    expect(replyStatements(statements.join('\n\n'), 'mysql')).toEqual(statements);
    expect(replyStatements('SELECT 1;\r\n-- next\r\nSELECT 2;', 'mysql')).toEqual(['SELECT 1;', '-- next\r\nSELECT 2;']);
    expect(replyStatements('SELECT 1; SELECT 2; -- end', 'mysql')).toEqual(['SELECT 1;', 'SELECT 2; -- end']);
  });

  it('uses the tab dialect and keeps unsafe splits and repeated batches whole', () => {
    const tsql = "SELECT ';'; SELECT 2;\nGO\n-- next\nSELECT [;];";
    expect(replyStatements(tsql, 'tsql')).toEqual(["SELECT ';'; SELECT 2;", '-- next\nSELECT [;];']);
    expect(replyStatements('SELECT 1;\nGO 9999999999', 'tsql')).toEqual(['SELECT 1;\nGO 9999999999']);
    for (const sql of ["SELECT 1; SELECT 'unfinished", 'SELECT 1; /* unfinished', 'SELECT $$a;b$$; SELECT 2;',
      'DELIMITER //\nSELECT 1//\nSELECT 2//', 'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END; SELECT 3;']) {
      expect(replyStatements(sql, 'mysql')).toEqual([sql]);
    }
  });

  it('only offers actions for marked SQL and warns before inserting original hidden characters', () => {
    for (const name of ['SQL', 'mysql', 'postgresql', 'sqlite', 'duckdb', 'tsql']) expect(isSqlFence(name)).toBe(true);
    vi.useFakeTimers();
    const apply = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const sql = "SELECT '\u202Ex';";
    const text = ['```', 'SELECT 0;', '```', '```python', 'SELECT 1;', '```', '```MySQL', sql, '```'].join('\n');
    render(<AgentReply text={text} streaming={false} disabled={false} action={{ kind: 'console-input', dialect: 'mysql', apply }} />);
    const button = screen.getByRole('button');
    expect(button.getAttribute('aria-label')).toContain("SELECT '⟦U+202E⟧x';");
    expect(screen.getByText(/Hidden characters/)).toBeTruthy();
    fireEvent.click(button);
    expect(screen.getByRole('alert').textContent).toContain('Could not insert');
    fireEvent.click(button);
    expect(apply).toHaveBeenLastCalledWith(sql);
    expect(screen.getByRole('status').textContent).toBe('Added to console.');
    act(() => vi.advanceTimersByTime(2500));
    expect(button.textContent).toBe('Put in console input');
  });
});
