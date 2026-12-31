import { ArrowLeftToLine } from 'lucide-react';
import type { ProposalChange } from '../assistant/tools';
import { useMemo, type ReactNode } from 'react';
import { lineDiff } from '../assistant/lineDiff';
import type { Review } from '../assistant/targets';
import { describeOutcome, type ProposalView } from '../assistant/useAgentTarget';
import { visibleText } from '../assistant/visibleText';
import { Statement, type InsertProps } from './agents/AgentReply';
import { CodeBlock } from './CodeBlock';

const kinds: Record<ProposalChange['tool'], Review['kind']> = {
  propose_sql_edit: 'sql-edit', propose_new_query: 'new-query', propose_console_input: 'console-input', propose_model_changes: 'model',
};
const headings: Record<Review['kind'], string> = {
  'sql-edit': 'Suggested change to this query', 'new-query': 'Suggested new query',
  'console-input': 'Suggested console input', model: 'Suggested model changes',
};
const applyLabels: Record<Review['kind'], string> = {
  'sql-edit': 'Apply to query', 'new-query': 'Open as new query', 'console-input': 'Put in console input', model: 'Apply to model',
};
const marks = { same: ' ', removed: '-', added: '+' } as const;

function Diff({ before, after, label }: { before: string; after: string; label: string }) {
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  return <CodeBlock className="agent-diff" label={label} text={lines.map(line => line.text).join('\n')}>{lines.map((line, index) =>
    <span key={index} className={`agent-diff-${line.kind}`}>{marks[line.kind]} {visibleText(line.text)}{'\n'}</span>)}</CodeBlock>;
}

/** `sql` wraps the box that shows the proposed SQL. */
function ReviewBody({ review, sql = box => box }: { review: Review; sql?: (box: ReactNode) => ReactNode }) {
  switch (review.kind) {
    case 'sql-edit': return sql(<Diff before={review.before} after={review.after} label="SQL diff" />);
    case 'console-input': return sql(<Diff before={review.before} after={review.after} label="Console input diff" />);
    case 'new-query': return <><p>New query document <strong>{visibleText(review.title)}</strong></p>{sql(<CodeBlock label="New query SQL" text={review.sql} />)}</>;
    case 'model': return <>
      <ul className="agent-changes" aria-label="Affected objects">{review.items.map((item, index) =>
        <li key={index}><strong>{item.change} {item.object}</strong> {visibleText(item.name)}{item.detail && <> — {visibleText(item.detail)}</>}</li>)}</ul>
      {review.issues.length > 0 && <ul className="agent-issues" aria-label="Validation">{review.issues.map((issue, index) =>
        <li key={index} data-severity={issue.severity}>{issue.severity === 'error' ? 'Error' : 'Warning'}: {visibleText(issue.objectName)} — {visibleText(issue.message)}</li>)}</ul>}
      {review.warnings.map((warning, index) => <p key={index} className="agent-warning">{visibleText(warning)}</p>)}
      {review.script && <details><summary>Generated SQL (preview only, not executed)</summary><CodeBlock text={review.script} /></details>}
    </>;
  }
}

/** A proposal under review: what it changes, and Apply or Reject; once decided, how it ended.
 *  SQL that was not applied can then still be inserted by hand (`insert`). */
export function ProposalReview({ view, source, insert, onDecide, onResend, onDismiss }: {
  view: ProposalView; /** The connection or model the proposal is for, and the query an edit changes. */ source: string; insert?: InsertProps; onDecide: (decision: 'accept' | 'reject') => void; onResend?: () => void; onDismiss: () => void;
}) {
  const unused = (view.state === 'settled' || view.state === 'unsent') && view.outcome !== 'accept' && view.sql?.trim() ? view.sql : null;
  const proposedEdit = view.state !== 'ready' && view.tool === 'propose_sql_edit';
  const statement = (box?: ReactNode) => unused && insert ? <Statement sql={unused} proposedEdit={proposedEdit} {...insert}>{box}</Statement> : box;
  return <section className="agent-proposal" aria-label="Agent proposal">
    <h3>{headings[view.state === 'ready' ? view.review.kind : kinds[view.tool]]}</h3>
    <p className="agent-source">{visibleText(source)}</p>
    <p>{visibleText(view.summary)}</p>
    {view.state === 'checking' && <p role="status">Checking the proposal…</p>}
    {view.state === 'ready' && <>
      <ReviewBody review={view.review} />
      {view.held && <p role="status" className="agent-warning">{view.held}</p>}
      <div className="agent-actions">
        <button type="button" className="secondary-button" onClick={() => onDecide('reject')}>Reject</button>
        <button type="button" className="run-button" onClick={() => onDecide('accept')}>
          {view.review.kind !== 'model' && <ArrowLeftToLine size={15} aria-hidden="true" />}
          {applyLabels[view.review.kind]}
        </button>
      </div>
    </>}
    {(view.state === 'settled' || view.state === 'unsent') && <>
      {view.review ? <ReviewBody review={view.review} sql={statement} /> : statement()}
      <p role="status">{view.outcome === 'accept' ? view.detail : describeOutcome(view.outcome)}</p>
      {view.outcome === 'invalid' && <pre className="agent-detail">{visibleText(view.detail)}</pre>}
      {view.state === 'unsent'
        ? <button type="button" className="run-button" onClick={onResend}>Send outcome again</button>
        : <button type="button" className="secondary-button" onClick={onDismiss}>Dismiss</button>}
    </>}
  </section>;
}
