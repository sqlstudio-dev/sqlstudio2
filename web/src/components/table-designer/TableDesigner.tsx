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

import { useCallback, useEffect, useState } from 'react';
import { CircleAlert, CircleCheck, Eye, EyeOff, LoaderCircle, RotateCcw, TriangleAlert } from 'lucide-react';
import { sqlApi } from '../../api/sqlApi';
import { useEditorSettings } from '../../editor/persistence';
import { useConnections } from '../../hooks/useConnections';
import { useSqlWorkspace } from '../../hooks/useWorkspaces';
import type { ChangeWarning, TableDraft } from '../../models/tableDesigner';
import { pluginFor } from '../../reducers/connectionsReducer';
import { isBusy, type TableDesignDocument } from '../../reducers/sqlWorkspaceReducer';
import { dialectFor, type SqlDialect } from '../../sql/dialects';
import { isDirty, normalizeDraft, type TableDesignAction } from '../../tableDesigner/design';
import { useDesignerCapabilities, usePlan, type Planner } from '../../tableDesigner/hooks';
import { SqlExecutionResult } from '../results/SqlExecutionResult';
import { CodeEditor } from '../sql-editor/CodeEditor';
import { Modal } from '../ui/Modal';
import { WorkspaceToolbar } from '../workspace/WorkspaceToolbar';
import { DesignerBody, designerStatus } from './DesignerBody';

export { designerSections } from './DesignerBody';

const noCompletion = () => null;
const ignore = () => undefined;
const sameDefinition = (a: TableDraft, b: TableDraft) => JSON.stringify(normalizeDraft(a)) === JSON.stringify(normalizeDraft(b));

type Conflict = { kind: 'changed'; definition: TableDraft } | { kind: 'missing' | 'error'; message: string };

/**
 * The connected table designer for one design document: create a table, or alter an existing one, on the tab's session.
 * Its target (connection and schema) is fixed when it opens. The plugin validates the draft and writes the SQL, which the
 * user reviews (and may edit) before it runs like any query.
 */
export function TableDesigner({ document, onApplied }: { document: TableDesignDocument; onApplied: (schema: string, table: string) => void }) {
  const workspace = useSqlWorkspace();
  const { state, metadata, designer } = workspace;
  const { design } = document;
  const { draft, target, original } = design;
  const { state: { plugins } } = useConnections();
  const plugin = pluginFor(plugins, state.connection);
  const dialect = dialectFor(plugin);
  const sessionId = state.sessionStatus === 'ready' ? state.session?.sessionId ?? null : null;
  const [capabilitiesState, retry] = useDesignerCapabilities(designer, sessionId);
  const capabilities = capabilitiesState.status === 'ready' ? capabilitiesState.capabilities : null;
  const planner = useCallback<Planner>((plannedDraft, plannedOriginal, signal) => sqlApi.planTable(sessionId!, plannedDraft, signal, plannedOriginal), [sessionId]);
  const { plan, current } = usePlan(sessionId ? planner : null, draft, Boolean(capabilities) && !design.created, original);
  const [typeErrors, setTypeErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [showPreview, setShowPreview] = useState(false);
  const [confirming, setConfirming] = useState<'reset' | 'reload' | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const latest = document.executions.at(-1);
  const busy = isBusy(state) || applying;
  const issues = plan.status === 'ready' ? plan.issues : [];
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

  const status = designerStatus({ design, plan, current, typeErrors: typeErrors.size, unchanged,
    checking: design.restored ? 'Checking the table on the server…' : undefined,
    applyLabel: original ? `Ready to apply ${statements.length} ${statements.length === 1 ? 'statement' : 'statements'}` : 'Ready to apply' });

  return <main className="console-main table-designer" aria-label={document.title}>
    {header}
    <DesignerBody documentId={document.id} design={design} capabilities={capabilities} plan={plan} current={current} readOnly={readOnly} dialect={dialect}
      dispatch={dispatch} onTypeError={onTypeError} targetHint={`On ${target.connectionName} · ${capabilities.dialect} ${capabilities.serverVersion}`}
      references={{ kind: 'metadata', store: metadata }} showPreview={showPreview}
      banner={<>
        {conflict && <div className="designer-conflict" role="alert">
          <TriangleAlert size={16} />
          {conflict.kind === 'changed' ? <>
            <p>The table changed on the server since this design was saved. Applying it as it is could undo those changes.</p>
            <button type="button" className="secondary-button" onClick={() => setConfirming('reload')}>Reload from the server</button>
            <button type="button" className="secondary-button" onClick={() => { dispatch({ type: 'DEFINITION_REBASED', definition: conflict.definition }); setConflict(null); }}>
              Keep my changes</button>
          </> : <p>{conflict.kind === 'missing' ? `The table no longer exists: ${conflict.message}` : `The table could not be checked: ${conflict.message}`}</p>}
        </div>}
        {notice && <div className={`schema-notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</div>}
      </>}
      output={latest && <section className="designer-output" aria-label="Output">
        <h2 className="designer-section-title">Output</h2>
        <SqlExecutionResult key={latest.id} execution={latest} />
      </section>} />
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
        <button type="button" className="run-button" onClick={() => { setConfirming(null); dispatch({ type: 'DESIGN_RESET' }); }}>Revert</button>
      </div>
    </Modal>}
    {confirming === 'reload' && conflict?.kind === 'changed' && <Modal title="Reload the table?" description="Your changes in this design are discarded and the table is shown as the server has it now."
      onClose={() => setConfirming(null)}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep my changes</button>
        <button type="button" className="run-button" onClick={() => { setConfirming(null); dispatch({ type: 'DEFINITION_LOADED', definition: conflict.definition }); setConflict(null); }}>Reload</button>
      </div>
    </Modal>}
  </main>;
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
