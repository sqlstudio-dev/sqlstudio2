import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeftToLine, Check, ChevronDown, FilePlus2 } from 'lucide-react';
import { isSqlFence, looksLikeSql, parseReply, replyStatements, type ReplyCode, type ReplyTail } from '../../assistant/reply';
import type { ReplySql } from '../../assistant/targets';
import { visibleText } from '../../assistant/visibleText';
import { useMenuDismiss } from '../../hooks/useMenuDismiss';
import { CodeBlock } from '../CodeBlock';
import { ContextMenu } from '../ui/ContextMenu';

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

export interface InsertProps {
  action: ReplySql;
  /** The query a click adds to; null for the console, or when no query is shown. */
  destination: string | null;
  disabled: boolean;
}

/** SQL with its insert control. `children` replaces the plain rendering of the SQL (a diff). `proposedEdit` marks SQL that
 *  was meant to replace a part of the query: the label says that it is added instead. */
export function Statement({ sql, action, destination, disabled, proposedEdit = false, children }: InsertProps & {
  sql: string; proposedEdit?: boolean; children?: ReactNode;
}) {
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!outcome?.ok) return;
    const timer = setTimeout(() => setOutcome(null), 1800);
    return () => clearTimeout(timer);
  }, [outcome]);
  const usable = !disabled && action.kind === 'append-query';
  if (menu && !usable) setMenu(null);
  useMenuDismiss(!!menu && usable, more, popup, () => setMenu(null));

  const title = visibleText(destination ?? 'query');
  const label = action.kind === 'console-input' ? 'Put in console input' : proposedEdit ? `Add the proposed SQL to ${title}` : `Add to ${title}`;
  const run = (insert: (sql: string) => boolean | 'unfinished', success: string) => {
    let applied: boolean | 'unfinished' = false;
    try { applied = insert(sql); } catch { /* reported below */ }
    setOutcome(applied === true ? { ok: true, text: success }
      : { ok: false, text: applied === 'unfinished' ? 'Close the unfinished string or comment before adding SQL.' : 'Could not insert SQL. Check the active document.' });
  };
  const insert = () => run(action.apply, action.kind === 'console-input' ? 'Added to console.' : `Added to ${title}.`);
  const closeMenu = () => { setMenu(null); more.current?.focus({ preventScroll: true }); };
  const Icon = outcome?.ok ? Check : ArrowLeftToLine;
  const shown = visibleText(sql);
  const preview = shown.length > 80 ? shown.slice(0, 79).replace(/[\uD800-\uDBFF]$/, '') + '…' : shown;
  return <div className="agent-statement">
    {children ?? <CodeBlock text={sql}>{shown}</CodeBlock>}
    {shown !== sql && <p className="agent-warning">Hidden characters are shown as escapes. Inserting this SQL keeps the original characters.</p>}
    <div className="agent-insert">
      <button type="button" className="icon-button" disabled={disabled} aria-live="off"
        title={label} aria-label={label + ' — ' + preview}
        onClick={insert}>
        <Icon size={15} aria-hidden="true" />
      </button>
      {action.kind === 'append-query' && <button ref={more} type="button" className="icon-button agent-insert-more" disabled={disabled}
        title="More ways to insert this SQL" aria-label="More ways to insert this SQL" aria-haspopup="menu" aria-expanded={!!menu}
        aria-controls={menu ? menuId : undefined}
        // A press outside closes an open menu. On its own button, the click that follows closes it instead of opening it again.
        onPointerDown={event => { if (menu) event.stopPropagation(); }}
        onClick={event => {
          if (menu) { closeMenu(); return; }
          const { left, bottom } = event.currentTarget.getBoundingClientRect();
          setMenu({ x: left, y: bottom + 2 });
        }}>
        <ChevronDown size={12} aria-hidden="true" />
      </button>}
    </div>
    {/* Outside the panel, so neither its scrolling nor the reply's list styles affect the menu. `aria-controls` tells whose it is. */}
    {menu && usable && createPortal(<div ref={popup} id={menuId}><ContextMenu label="More ways to insert this SQL" x={menu.x} y={menu.y}
      items={[{ id: 'add', label, icon: <ArrowLeftToLine size={14} aria-hidden="true" /> },
        { id: 'new', label: 'Open in a new tab', icon: <FilePlus2 size={14} aria-hidden="true" /> }]}
      // A press outside keeps the focus the user gives it.
      onClose={press => { if (press) setMenu(null); else closeMenu(); }}
      // Focus returns first: adding to the query then moves it to the editor.
      onChoose={id => { closeMenu(); if (id === 'add') insert(); else run(action.openNew, 'Opened in a new tab.'); }} /></div>, document.body)}
    <span role="status" className="sr-only">{outcome?.ok ? outcome.text : ''}</span>
    {outcome && !outcome.ok && <p className="agent-error" role="alert">{outcome.text}</p>}
  </div>;
}

function SqlBlock({ text, info, action, ...insert }: InsertProps & { text: string; info: string }) {
  const { dialect, engine } = action;
  const statements = useMemo(() => isSqlFence(info) || (!info && looksLikeSql(text, dialect)) ? replyStatements(text, dialect, engine) : [],
    [text, info, dialect, engine]);
  if (!statements.length) return <CodeBlock text={text} />;
  return <>{statements.map((sql, index) => <Statement key={index} sql={sql} action={action} {...insert} />)}</>;
}

interface Props extends ReplyTail {
  streaming: boolean;
  action?: ReplySql;
  destination?: string | null;
  disabled: boolean;
}

/** The conversation re-renders on every delta. Keep earlier replies and their controls mounted and untouched. */
export const AgentReply = memo(function AgentReply({ text, continuedFence, streaming, action, destination = null, disabled }: Props) {
  const blocks = useMemo(() => parseReply(text, continuedFence), [text, continuedFence]);
  const code = (block: ReplyCode, key?: number) => <div className="agent-code" key={key}>
    {block.info && <div className="agent-note">{visibleText(block.info)}</div>}
    {block.closed && !block.cut && !streaming && action && block.text.trim()
      ? <SqlBlock text={block.text} info={block.info} action={action} destination={destination} disabled={disabled} />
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
