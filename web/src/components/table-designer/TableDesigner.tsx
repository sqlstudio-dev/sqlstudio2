/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { CircleAlert, CircleCheck, Eye, EyeOff, LoaderCircle, RotateCcw, Table2, TriangleAlert } from 'lucide-react';
import { sqlApi } from '../../api/sqlApi';
import { useEditorSettings } from '../../editor/persistence';
import { useConnections } from '../../hooks/useConnections';
import { useSqlWorkspace } from '../../hooks/useWorkspaces';
import type { ChangeWarning, DesignerSection, TableDesignerCapabilities, TableDraft } from '../../models/tableDesigner';
import { pluginFor } from '../../reducers/connectionsReducer';
import { isBusy, type TableDesignDocument } from '../../reducers/sqlWorkspaceReducer';
import { dialectFor, type SqlDialect } from '../../sql/dialects';
import {
  canMoveColumn, columnDependents, emptyIndex, isDirty, isUniqueColumn, issuesByPath, normalizeDraft, type TableDesignAction,
} from '../../tableDesigner/design';
import { useDesignerCapabilities, usePlan } from '../../tableDesigner/hooks';
import { SqlExecutionResult } from '../results/SqlExecutionResult';
import { CodeEditor } from '../sql-editor/CodeEditor';
import { Modal } from '../ui/Modal';
import { WorkspaceToolbar } from '../workspace/WorkspaceToolbar';
import { ColumnDetails } from './ColumnDetails';
import { ColumnGrid } from './ColumnGrid';
import { Field } from './fields';
import { ForeignKeysSection, IndexesSection, OptionsSection, PartitioningSection, TriggersSection } from './sections';

const noCompletion = () => null;
const ignore = () => undefined;
const SECTION_LABELS: Record<DesignerSection, string> = {
  columns: 'Columns', indexes: 'Indexes', foreignKeys: 'Foreign Keys', triggers: 'Triggers', partitioning: 'Partitioning', options: 'Options',
};
const SECTION_PATHS: Record<DesignerSection, string> = {
  columns: 'columns', indexes: 'indexes', foreignKeys: 'foreignKeys', triggers: 'triggers', partitioning: 'partitioning', options: 'options',
};
const sameDefinition = (a: TableDraft, b: TableDraft) => JSON.stringify(normalizeDraft(a)) === JSON.stringify(normalizeDraft(b));

/** The sections a server supports; older backends declare none, which means Columns plus Options when it has options. */
export function designerSections(capabilities: TableDesignerCapabilities): DesignerSection[] {
  return capabilities.sections ?? ['columns', ...(capabilities.tableOptions.length ? ['options' as const] : [])];
}

type Conflict = { kind: 'changed'; definition: TableDraft } | { kind: 'missing' | 'error'; message: string };

/**
 * Table designer for one design document: create a table, or alter an existing one. Its target (connection and schema)
 * is fixed when it opens. Types, attributes, options and sections come from the connection's plugin; the plugin validates
 * the draft and writes the SQL, which the user reviews (and may edit) before it runs on the tab's session like any query.
 */
export function TableDesigner({ document, onApplied }: { document: TableDesignDocument; onApplied: (schema: string, table: string) => void }) {
  const workspace = useSqlWorkspace();
  const { state, metadata, designer } = workspace;
  const { design } = document;
  const { draft, target, original } = design;
  const { state: { plugins } } = useConnections();
  const plugin = pluginFor(plugins, state.connection);
  const dialect = dialectFor(plugin);
  const settings = useEditorSettings();
  const sessionId = state.sessionStatus === 'ready' ? state.session?.sessionId ?? null : null;
  const [capabilitiesState, retry] = useDesignerCapabilities(designer, sessionId);
  const capabilities = capabilitiesState.status === 'ready' ? capabilitiesState.capabilities : null;
  const { plan, current } = usePlan(sessionId, draft, Boolean(capabilities) && !design.created, original);
  const [selected, setSelected] = useState<string>(draft.columns[0]?.id ?? design.insertionId);
  const [typeErrors, setTypeErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [showPreview, setShowPreview] = useState(false);
  const [confirming, setConfirming] = useState<'reset' | 'reload' | { columnId: string; reasons: string[] } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const latest = document.executions.at(-1);
  const busy = isBusy(state) || applying;
  const issues = plan.status === 'ready' ? plan.issues : [];
  const byPath = useMemo(() => issuesByPath(issues), [issues]);
  const statements = plan.status === 'ready' ? plan.statements : [];
  const dirty = isDirty(design);
  const readOnly = design.created || busy;
  const unchanged = Boolean(original) && plan.status === 'ready' && !statements.length && !issues.length;
  const canApply = current && plan.status === 'ready' && !issues.length && statements.length > 0 && typeErrors.size === 0 && !busy
    && !design.created && !design.restored;
  const dispatch = (action: TableDesignAction) => workspace.changeDesign(document.id, action);

  // A design restored after a restart is compared with the table as the server has it now, before anything can be applied.
  const restoredName = design.restored && original ? original.name : null;
  useEffect(() => {
    if (!restoredName || !sessionId || !original) return;
    let active = true;
    sqlApi.tableDefinition(sessionId, target.schema, restoredName).then((response) => {
      if (!active) return;
      if (response.type === 'error') setConflict({ kind: response.error.reason === 'missing' ? 'missing' : 'error', message: response.error.message });
      else if (sameDefinition(response.definition, original)) workspace.changeDesign(document.id, { type: 'RESTORE_CHECKED' });
      else setConflict({ kind: 'changed', definition: response.definition });
    }, (error: unknown) => { if (active) setConflict({ kind: 'error', message: error instanceof Error ? error.message : 'The table could not be read.' }); });
    return () => { active = false; };
  }, [restoredName, sessionId, original, target.schema, workspace, document.id]);

  const onTypeError = (key: string, message: string | null) => setTypeErrors((errors) => {
    if ((errors.get(key) ?? null) === message) return errors;
    const next = new Map(errors);
    if (message) next.set(key, message); else next.delete(key);
    return next;
  });
  const remove = (columnId: string) => {
    const index = draft.columns.findIndex((column) => column.id === columnId);
    dispatch({ type: 'COLUMN_REMOVED', columnId });
    setSelected(draft.columns[index + 1]?.id ?? draft.columns[index - 1]?.id ?? design.insertionId);
    onTypeError(columnId, null);
    onTypeError(`${columnId}:details`, null);
  };
  const requestDelete = (columnId: string) => {
    const reasons = columnDependents(draft, columnId);
    if (reasons.length) setConfirming({ columnId, reasons });
    else remove(columnId);
  };

  /** Runs the reviewed statements, then shows what the server now has: the new table, or the altered definition. */
  const apply = async (run: string[], script: string, manual: boolean) => {
    setReviewing(false);
    if (!sessionId || busy) return;
    setApplying(true);
    setNotice(null);
    try {
      const outcome = await workspace.run({ documentId: document.id, statements: run, sql: script });
      if (outcome.completed === 0) return; // the output shows the server's error; the design stays as it is
      const name = draft.name;
      const partial = outcome.completed < outcome.total;
      if (original) {
        metadata?.invalidate({ schema: target.schema, table: original.name });
        metadata?.invalidate({ schema: target.schema, kind: 'tables' });
        // Read back what the server has now, even after a partial run, so the next change starts from the truth.
        let response = await sqlApi.tableDefinition(sessionId, target.schema, name).catch(() => null);
        if ((!response || response.type === 'error') && name !== original.name) response = await sqlApi.tableDefinition(sessionId, target.schema, original.name).catch(() => null);
        if (response?.type === 'definition') dispatch({ type: 'DEFINITION_LOADED', definition: response.definition });
      } else {
        metadata?.invalidate({ schema: target.schema, kind: 'tables' });
        dispatch({ type: 'DESIGN_CREATED' });
      }
      onApplied(target.schema, name);
      setNotice(partial
        ? { kind: 'error', text: `${outcome.completed} of ${outcome.total} statements completed; the rest did not run. See the output below.` }
        : { kind: 'info', text: `${manual ? 'Your edited SQL ran. ' : ''}${original ? `Table ${name} was altered.` : `Table ${name} was created in ${target.schema}.`}` });
    } finally { setApplying(false); }
  };

  const header = <WorkspaceToolbar>{null}</WorkspaceToolbar>;
  if (plugin && !plugin.tableDesigner) {
    return <main className="console-main table-designer">{header}<div className="designer-message" role="status">
      <CircleAlert size={18} /><p>Designing tables visually is not available for {plugin.name} connections. Use CREATE or ALTER TABLE statements in a query instead.</p>
    </div></main>;
  }
  if (!capabilities) {
    return <main className="console-main table-designer">{header}<div className="designer-message" role={capabilitiesState.status === 'error' ? 'alert' : 'status'}>
      {capabilitiesState.status === 'error'
        ? <><CircleAlert size={18} /><p>{capabilitiesState.reason === 'unsupported' ? capabilitiesState.message : `The server's table options could not be read: ${capabilitiesState.message}`}</p>
          {capabilitiesState.reason !== 'unsupported' && sessionId && <button type="button" className="secondary-button" onClick={retry}>Retry</button>}</>
        : <><LoaderCircle size={18} className="spin" /><p>Reading the data types this server supports…</p></>}
    </div></main>;
  }
  if (original && capabilities.alter === false) {
    return <main className="console-main table-designer">{header}<div className="designer-message" role="status">
      <CircleAlert size={18} /><p>Altering existing tables is not available for {capabilities.dialect} connections.</p></div></main>;
  }

  const sections = designerSections(capabilities);
  const section = sections.includes(design.section) ? design.section : 'columns';
  const sectionIssues = (item: DesignerSection) => issues.filter((issue) => issue.path === SECTION_PATHS[item] || issue.path.startsWith(`${SECTION_PATHS[item]}.`)).length;
  const status = design.created ? { icon: <CircleCheck size={14} />, text: 'Created. Open it with Alter Table… to change it.' }
    : design.restored ? { icon: <TriangleAlert size={14} />, text: 'Checking the table on the server…' }
    : plan.status === 'error' ? { icon: <CircleAlert size={14} />, text: plan.message }
    : typeErrors.size ? { icon: <CircleAlert size={14} />, text: 'A data type could not be read.' }
    : !current ? { icon: <LoaderCircle size={14} className="spin" />, text: 'Checking…' }
    : issues.length ? { icon: <CircleAlert size={14} />, text: `${issues.length} ${issues.length === 1 ? 'problem' : 'problems'} to fix before applying` }
    : unchanged ? { icon: <CircleCheck size={14} />, text: 'No changes' }
    : { icon: <CircleCheck size={14} />, text: original ? `Ready to apply ${statements.length} ${statements.length === 1 ? 'statement' : 'statements'}` : 'Ready to apply' };
  const generalIssues = issues.filter((issue) => issue.path === 'columns' || issue.path === 'indexes' || issue.path === 'foreignKeys' || issue.path === 'triggers');
  const selectedColumn = draft.columns.find((column) => column.id === selected) ?? null;
  const reorder = capabilities.columnReorder !== false;
  const sectionProps = { design, capabilities, issues: byPath, readOnly, dispatch };
  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = sections.indexOf(section);
    const next = event.key === 'ArrowRight' ? sections[(index + 1) % sections.length] : event.key === 'ArrowLeft' ? sections[(index - 1 + sections.length) % sections.length]
      : event.key === 'Home' ? sections[0] : event.key === 'End' ? sections.at(-1) : undefined;
    if (!next) return;
    event.preventDefault();
    dispatch({ type: 'SECTION_SELECTED', section: next });
    event.currentTarget.querySelector<HTMLElement>(`[data-section="${next}"]`)?.focus();
  };

  return <main className="console-main table-designer" aria-label={document.title}>
    {header}
    <div className="designer-scroll console-scroll">
      <section className="designer-header" aria-label="Table">
        <Table2 size={30} className="designer-icon" aria-hidden="true" />
        <fieldset className="designer-header-fields" disabled={readOnly}>
          <Field label="Table name" messages={byPath.get('name')}>{(props) =>
            <input {...props} type="text" spellCheck={false} maxLength={capabilities.maxIdentifierLength * 4} value={draft.name}
              onChange={(event) => dispatch({ type: 'TABLE_CHANGED', patch: { name: event.target.value } })} />}</Field>
          <Field label="Schema" hint={`On ${target.connectionName} · ${capabilities.dialect} ${capabilities.serverVersion}`} messages={byPath.get('schema')}>{(props) =>
            <input {...props} type="text" value={target.schema} readOnly />}</Field>
          {capabilities.tableComments && <Field label="Comment" messages={byPath.get('comment')}>{(props) =>
            <input {...props} type="text" maxLength={capabilities.maxTableComment} value={draft.comment}
              onChange={(event) => dispatch({ type: 'TABLE_CHANGED', patch: { comment: event.target.value } })} />}</Field>}
        </fieldset>
        {dirty && <span className="designer-dirty" role="status">Unsaved changes</span>}
      </section>
      {conflict && <div className="designer-conflict" role="alert">
        <TriangleAlert size={16} />
        {conflict.kind === 'changed' ? <>
          <p>The table changed on the server since this design was saved. Applying it as it is could undo those changes.</p>
          <button type="button" className="secondary-button" onClick={() => setConfirming('reload')}>Reload from the server</button>
          <button type="button" className="secondary-button" onClick={() => { dispatch({ type: 'DEFINITION_REBASED', definition: conflict.definition }); setConflict(null); }}>
            Keep my changes</button>
        </> : <p>{conflict.kind === 'missing' ? `The table no longer exists: ${conflict.message}` : `The table could not be checked: ${conflict.message}`}</p>}
      </div>}
      {capabilities.warnings.map((warning) => <p key={warning} className="designer-warning" role="status">{warning}</p>)}
      {(draft.origin?.notes as string[] | undefined)?.map((note) => <p key={note} className="designer-warning" role="status">{note}</p>)}
      {notice && <div className={`schema-notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</div>}
      {generalIssues.map((issue) => <p key={issue.path + issue.message} className="field-error">{issue.message}</p>)}

      <div className="designer-tabs" role="tablist" aria-label="Table designer sections" onKeyDown={onTabKey}>
        {sections.map((item) => {
          const count = sectionIssues(item);
          return <button key={item} type="button" role="tab" data-section={item} id={`${document.id}-${item}-tab`} aria-controls={`${document.id}-${item}-panel`}
            aria-selected={item === section} tabIndex={item === section ? 0 : -1} onClick={() => dispatch({ type: 'SECTION_SELECTED', section: item })}>
            {SECTION_LABELS[item]}{count > 0 && <span className="section-issues" aria-label={`${count} ${count === 1 ? 'problem' : 'problems'}`}>{count}</span>}
          </button>;
        })}
      </div>
      <div className="designer-panel" role="tabpanel" id={`${document.id}-${section}-panel`} aria-labelledby={`${document.id}-${section}-tab`}>
        {section === 'columns' && <>
          <ColumnGrid design={design} capabilities={capabilities} issues={byPath} selectedId={selected} readOnly={readOnly}
            onSelect={setSelected} dispatch={dispatch} onDelete={requestDelete} onTypeError={onTypeError} />
          <Splitter height={design.layout.detailsHeight} onResize={(height) => dispatch({ type: 'LAYOUT_CHANGED', patch: { detailsHeight: height } })} />
          <div className="details-pane" style={design.layout.detailsHeight ? { height: design.layout.detailsHeight } : undefined}>
            <ColumnDetails column={selectedColumn} position={draft.columns.findIndex((column) => column.id === selected)} count={draft.columns.length}
              unique={selectedColumn ? isUniqueColumn(draft, selectedColumn) : false}
              onUnique={(unique) => selectedColumn && (capabilities.indexes
                ? dispatch(unique ? { type: 'COLUMN_UNIQUE_SET', columnId: selectedColumn.id, unique: true, index: emptyIndex(crypto.randomUUID(), capabilities.indexes.defaultType, {
                  name: `${selectedColumn.name || 'column'}_UNIQUE`, unique: true, constraint: capabilities.indexes.uniqueConstraints,
                  columns: [{ columnId: selectedColumn.id, descending: false, length: null }] }) } : { type: 'COLUMN_UNIQUE_SET', columnId: selectedColumn.id, unique: false })
                : dispatch({ type: 'COLUMN_CHANGED', columnId: selectedColumn.id, patch: { unique } }))}
              canMove={(offset) => Boolean(selectedColumn) && canMoveColumn(design, reorder, selectedColumn!.id, offset)}
              capabilities={capabilities} issues={byPath} readOnly={readOnly} dispatch={dispatch} onDelete={requestDelete} onTypeError={onTypeError} />
          </div>
        </>}
        {section === 'indexes' && capabilities.indexes && <IndexesSection {...sectionProps} />}
        {section === 'foreignKeys' && capabilities.foreignKeys && <ForeignKeysSection {...sectionProps} metadata={metadata} />}
        {section === 'triggers' && capabilities.triggers && <TriggersSection {...sectionProps} documentId={document.id} language={dialect.language} />}
        {section === 'partitioning' && capabilities.partitioning && <PartitioningSection {...sectionProps} />}
        {section === 'options' && <OptionsSection {...sectionProps} />}
      </div>

      {showPreview && <section className="designer-preview" aria-label="Generated SQL">
        <h2 className="designer-section-title">Generated SQL <small>read-only; edit it when applying</small></h2>
        {plan.status === 'ready' && statements.length && current
          ? <div className="designer-preview-editor"><CodeEditor documentId={`${document.id}:preview`} documentIds={[`${document.id}:preview`]}
            value={plan.script} label={`Generated SQL for ${draft.name || 'the table'}`} settings={settings} readOnly
            completion={noCompletion} onChange={ignore} onRun={ignore} onFormat={ignore} onCursor={ignore} language={dialect.language} /></div>
          : <p className="sql-editor-empty">{design.created ? 'The table has been created.' : unchanged ? 'Nothing has changed.' : 'Fix the problems above to see the SQL.'}</p>}
      </section>}

      {latest && <section className="designer-output" aria-label="Output">
        <h2 className="designer-section-title">Output</h2>
        <SqlExecutionResult key={latest.id} execution={latest} />
      </section>}
    </div>
    <footer className="designer-footer">
      <span className="designer-status" role="status">{status.icon} {status.text}</span>
      <button type="button" className="secondary-button" aria-pressed={showPreview} onClick={() => setShowPreview((value) => !value)}>
        {showPreview ? <EyeOff size={13} /> : <Eye size={13} />} Preview SQL</button>
      {!design.created && <button type="button" className="secondary-button" disabled={!dirty || busy}
        onClick={() => setConfirming('reset')}><RotateCcw size={13} /> Revert</button>}
      {!design.created && <button type="button" className="run-button" disabled={!canApply} onClick={() => setReviewing(true)}>
        {applying ? <LoaderCircle size={13} className="spin" /> : <CircleCheck size={13} />} Apply</button>}
    </footer>

    {reviewing && plan.status === 'ready' && <ReviewDialog title={original ? `Apply changes to ${original.name}?` : `Create table ${draft.name}?`}
      target={`Runs on ${target.connectionName} (${state.connection?.host}:${state.connection?.port}) in schema ${target.schema}, ${capabilities.dialect} ${capabilities.serverVersion}.`}
      warnings={plan.warnings} script={plan.script} statements={statements} dialect={dialect} applyLabel={original ? 'Apply changes' : 'Create table'}
      documentId={document.id} onCancel={() => setReviewing(false)} onApply={(run, script, manual) => void apply(run, script, manual)} />}
    {confirming === 'reset' && <Modal title="Revert the design?" description="All changes since the designer opened are discarded." onClose={() => setConfirming(null)}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep editing</button>
        <button type="button" className="run-button" onClick={() => { setConfirming(null); dispatch({ type: 'DESIGN_RESET' }); setSelected(design.insertionId); }}>Revert</button>
      </div>
    </Modal>}
    {confirming === 'reload' && conflict?.kind === 'changed' && <Modal title="Reload the table?" description="Your changes in this design are discarded and the table is shown as the server has it now."
      onClose={() => setConfirming(null)}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep my changes</button>
        <button type="button" className="run-button" onClick={() => { setConfirming(null); dispatch({ type: 'DEFINITION_LOADED', definition: conflict.definition }); setConflict(null); }}>Reload</button>
      </div>
    </Modal>}
    {confirming && typeof confirming === 'object' && <Modal title="Delete this column?" onClose={() => setConfirming(null)}
      description={`It is still used: ${confirming.reasons.join('; ')}.`}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep it</button>
        <button type="button" className="run-button danger-button" onClick={() => { const { columnId } = confirming; setConfirming(null); remove(columnId); }}>Delete column</button>
      </div>
    </Modal>}
  </main>;
}

/** Drag, or focus and use the arrow keys, to give the details pane more or less height. */
function Splitter({ height, onResize }: { height: number | null; onResize: (height: number) => void }) {
  const start = useRef<{ y: number; height: number } | null>(null);
  const current = height ?? 260;
  const clamp = (value: number) => Math.max(120, Math.min(900, Math.round(value)));
  return <div className="designer-splitter" role="separator" aria-orientation="horizontal" aria-label="Resize column details" tabIndex={0}
    aria-valuenow={current} aria-valuemin={120} aria-valuemax={900}
    onPointerDown={(event) => { event.preventDefault(); start.current = { y: event.clientY, height: current }; event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={(event) => { if (start.current) onResize(clamp(start.current.height - (event.clientY - start.current.y))); }}
    onPointerUp={(event) => { start.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }}
    onKeyDown={(event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      onResize(clamp(current + (event.key === 'ArrowUp' ? 20 : -20)));
    }} />;
}

/**
 * The last step before structural changes: the target, the consequences, and the SQL in an editor. Dangerous changes
 * need an explicit acknowledgement. Edited SQL runs as written, split with the dialect's rules (DELIMITER, GO).
 */
function ReviewDialog({ title, target, warnings, script, statements, dialect, applyLabel, documentId, onCancel, onApply }: {
  title: string; target: string; warnings: ChangeWarning[]; script: string; statements: string[]; dialect: SqlDialect; applyLabel: string;
  documentId: string; onCancel: () => void; onApply: (statements: string[], script: string, manual: boolean) => void;
}) {
  const settings = useEditorSettings();
  const [text, setText] = useState(script);
  const [accepted, setAccepted] = useState(false);
  const dangerous = warnings.some((warning) => warning.severity === 'danger');
  const edited = text !== script;
  const parsed = edited ? dialect.script(text) : { statements };
  const error = 'error' in parsed ? parsed.error : !parsed.statements.length ? 'There is nothing to run.' : null;
  return <Modal title={title} description={target} onClose={onCancel}>
    {warnings.length > 0 && <ul className="designer-warnings" aria-label="Consequences">
      {warnings.map((warning) => <li key={warning.message} className={warning.severity}>
        {warning.severity === 'danger' ? <CircleAlert size={13} /> : <TriangleAlert size={13} />} {warning.message}</li>)}
    </ul>}
    <div className="designer-preview-editor review-editor"><CodeEditor documentId={`${documentId}:review`} documentIds={[`${documentId}:review`]} value={text}
      label="SQL to run" settings={settings} readOnly={false} completion={noCompletion} onChange={setText} onRun={ignore} onFormat={ignore}
      onCursor={ignore} language={dialect.language} /></div>
    {edited && <p className="designer-warning" role="status">You edited the SQL: it runs exactly as written, not as the design describes.</p>}
    {error && <p className="field-error" role="alert">{error}</p>}
    {!edited && statements.length > 1 && <p className="field-hint">These statements run one after another; DDL is not rolled back if a later one fails.</p>}
    {dangerous && <label className="designer-flag"><input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
      {' '}I understand that data will be lost</label>}
    <div className="dialog-actions">
      <button type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
      <button type="button" className={`run-button${dangerous ? ' danger-button' : ''}`} disabled={Boolean(error) || (dangerous && !accepted)}
        onClick={() => { if (!('error' in parsed)) onApply(parsed.statements, text, edited); }}>{applyLabel}</button>
    </div>
  </Modal>;
}
