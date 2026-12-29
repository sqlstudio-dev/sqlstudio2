import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowLeftToLine, Check } from 'lucide-react';
import { isSqlFence, parseReply, replyStatements, type ReplyCode, type ReplyTail } from '../../assistant/reply';
import type { AgentTarget } from '../../assistant/targets';
import { visibleText } from '../../assistant/visibleText';
import { CodeBlock } from '../CodeBlock';

type ReplySql = NonNullable<AgentTarget['replySql']>;

/** Only paired inline delimiters have meaning. All content, including HTML and links, stays in text nodes. */
function inline(text: string): ReactNode {
  const safe = visibleText(text);
  const nodes: ReactNode[] = [];
  let start = 0;
  for (const match of safe.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)) {
    if (match.index > start) nodes.push(safe.slice(start, match.index));
    nodes.push(match[1] ? <code key={match.index}>{match[1]}</code> : <strong key={match.index}>{match[2]}</strong>);
    start = match.index + match[0].length;
  }
  if (!start) return safe;
  if (start < safe.length) nodes.push(safe.slice(start));
  return nodes;
}

export function Statement({ sql, action, disabled }: { sql: string; action: ReplySql; disabled: boolean }) {
  const [result, setResult] = useState<'idle' | 'added' | 'failed' | 'unfinished'>('idle');
  useEffect(() => {
    if (result !== 'added') return;
    const timer = setTimeout(() => setResult('idle'), 1800);
    return () => clearTimeout(timer);
  }, [result]);
  const insert = () => {
    try {
      const applied = action.apply(sql);
      setResult(applied === 'unfinished' ? applied : applied ? 'added' : 'failed');
    } catch {
      setResult('failed');
    }
  };
  const consoleInput = action.kind === 'console-input';
  const label = consoleInput ? 'Put in console input' : 'Add to query';
  const success = consoleInput ? 'Added to console' : 'Added to query';
  const Icon = result === 'added' ? Check : ArrowLeftToLine;
  const shown = visibleText(sql);
  const preview = shown.length > 80 ? shown.slice(0, 79).replace(/[\uD800-\uDBFF]$/, '') + '…' : shown;
  return <div className="agent-statement">
    <CodeBlock text={sql}>{shown}</CodeBlock>
    {shown !== sql && <p className="agent-warning">Hidden characters are shown as escapes. Inserting this SQL keeps the original characters.</p>}
    <button type="button" className="icon-button" disabled={disabled} aria-live="off"
      title={label} aria-label={label + ' — ' + preview}
      onKeyDown={event => { if (event.key === 'Enter') event.stopPropagation(); }}
      onClick={insert}>
      <Icon size={15} aria-hidden="true" />
    </button>
    <span role="status" className="sr-only">{result === 'added' ? success + '.' : ''}</span>
    {result === 'unfinished' && <p className="agent-error" role="alert">Close the unfinished string or comment before adding SQL.</p>}
    {result === 'failed' && <p className="agent-error" role="alert">Could not insert SQL. Check the active document.</p>}
  </div>;
}

function SqlBlock({ text, action, disabled }: { text: string; action: ReplySql; disabled: boolean }) {
  const statements = useMemo(() => replyStatements(text, action.dialect, action.engine), [text, action.dialect, action.engine]);
  return <>{statements.map((sql, index) => <Statement key={index} sql={sql} action={action} disabled={disabled} />)}</>;
}

interface Props extends ReplyTail {
  streaming: boolean;
  action?: ReplySql;
  disabled: boolean;
}

/** The conversation re-renders on every delta. Keep earlier replies and their controls mounted and untouched. */
export const AgentReply = memo(function AgentReply({ text, continuedFence, streaming, action, disabled }: Props) {
  const blocks = useMemo(() => parseReply(text, continuedFence), [text, continuedFence]);
  const code = (block: ReplyCode, key?: number) => <div className="agent-code" key={key}>
    {block.info && <div className="agent-note">{visibleText(block.info)}</div>}
    {block.closed && !streaming && action && isSqlFence(block.info) && block.text.trim()
      ? <SqlBlock text={block.text} action={action} disabled={disabled} />
      : <CodeBlock text={block.text} />}
  </div>;
  return <>{blocks.map((block, index) => {
    switch (block.kind) {
      case 'paragraph': return <p key={index}>{inline(block.text)}</p>;
      case 'heading': {
        const Heading = block.tag;
        return <Heading key={index} className="agent-reply-heading">{inline(block.text)}</Heading>;
      }
      case 'list': {
        const start = block.items[0].number;
        const items = block.items.map(({ number, content }, i) => <li key={i} value={number}>
          {typeof content === 'string' ? inline(content) : code(content)}
        </li>);
        return start === undefined ? <ul key={index}>{items}</ul> : <ol key={index} start={start}>{items}</ol>;
      }
      case 'table': return <div className="agent-table" key={index} tabIndex={0} role="region" aria-label="Reply table">
        <table>
          <thead><tr>{block.header.map((cell, i) => <th key={i} scope="col">{inline(cell)}</th>)}</tr></thead>
          <tbody>{block.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{inline(cell)}</td>)}</tr>)}</tbody>
        </table>
      </div>;
      case 'code': return code(block, index);
    }
  })}</>;
});
