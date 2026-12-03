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

import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { CircleAlert, CircleCheck, LoaderCircle, Table2, TriangleAlert } from 'lucide-react';
import { useEditorSettings } from '../../editor/persistence';
import type { DesignerSection, TableDesignerCapabilities } from '../../models/tableDesigner';
import type { SqlDialect } from '../../sql/dialects';
import {
  canMoveColumn, columnDependents, emptyIndex, isDirty, isUniqueColumn, issuesByPath, type TableDesign, type TableDesignAction,
} from '../../tableDesigner/design';
import type { PlanState } from '../../tableDesigner/hooks';
import { CodeEditor } from '../sql-editor/CodeEditor';
import { Modal } from '../ui/Modal';
import { ColumnDetails } from './ColumnDetails';
import { ColumnGrid } from './ColumnGrid';
import { Field } from './fields';
import { ForeignKeysSection, IndexesSection, OptionsSection, PartitioningSection, TriggersSection, type ReferenceSource } from './sections';

const noCompletion = () => null;
const ignore = () => undefined;
const SECTION_LABELS: Record<DesignerSection, string> = {
  columns: 'Columns', indexes: 'Indexes', foreignKeys: 'Foreign Keys', triggers: 'Triggers', partitioning: 'Partitioning', options: 'Options',
};

/** The sections a server supports; older backends declare none, which means Columns plus Options when it has options. */
export function designerSections(capabilities: TableDesignerCapabilities): DesignerSection[] {
  return capabilities.sections ?? ['columns', ...(capabilities.tableOptions.length ? ['options' as const] : [])];
}

/** The footer status line, shared by connected and offline designers. */
export function designerStatus({ design, plan, current, typeErrors, checking, unchanged, applyLabel }: {
  design: TableDesign; plan: PlanState; current: boolean; typeErrors: number; checking?: string; unchanged: boolean; applyLabel: string;
}): { icon: ReactNode; text: string } {
  const issues = plan.status === 'ready' ? plan.issues : [];
  if (design.created) return { icon: <CircleCheck size={14} />, text: 'Created. Open it with Alter Table… to change it.' };
  if (checking) return { icon: <TriangleAlert size={14} />, text: checking };
  if (plan.status === 'error') return { icon: <CircleAlert size={14} />, text: plan.message };
  if (typeErrors) return { icon: <CircleAlert size={14} />, text: 'A data type could not be read.' };
  if (!current) return { icon: <LoaderCircle size={14} className="spin" />, text: 'Checking…' };
  if (issues.length) return { icon: <CircleAlert size={14} />, text: `${issues.length} ${issues.length === 1 ? 'problem' : 'problems'} to fix before applying` };
  if (unchanged) return { icon: <CircleCheck size={14} />, text: 'No changes' };
  return { icon: <CircleCheck size={14} />, text: applyLabel };
}

interface DesignerBodyProps {
  /** Ids of editors inside the designer derive from it; unique per open design. */
  documentId: string;
  design: TableDesign;
  capabilities: TableDesignerCapabilities;
  plan: PlanState;
  current: boolean;
  readOnly: boolean;
  dialect: SqlDialect;
  dispatch: (action: TableDesignAction) => void;
  onTypeError: (key: string, message: string | null) => void;
  /** Shown under the schema: where the table lives (connection and server, or the model's target). */
  targetHint: string;
  references: ReferenceSource;
  showPreview: boolean;
  /** Banners above the sections: conflicts, notices. */
  banner?: ReactNode;
  /** Below the sections: the output of applied statements. */
  output?: ReactNode;
}

/**
 * The shared body of the table designer, for connected and offline modes alike: header, the plugin's sections, column
 * details and the SQL preview. The host supplies the plan, applies it, and renders its own toolbar and footer.
 */
export function DesignerBody({ documentId, design, capabilities, plan, current, readOnly, dialect, dispatch, onTypeError, targetHint, references,
  showPreview, banner, output }: DesignerBodyProps) {
  const settings = useEditorSettings();
  const { draft, target } = design;
  const [selected, setSelected] = useState<string>(draft.columns[0]?.id ?? design.insertionId);
  const [confirming, setConfirming] = useState<{ columnId: string; reasons: string[] } | null>(null);
  const issues = plan.status === 'ready' ? plan.issues : [];
  const byPath = useMemo(() => issuesByPath(issues), [issues]);
  const statements = plan.status === 'ready' ? plan.statements : [];
  const dirty = isDirty(design);
  const unchanged = Boolean(design.original) && plan.status === 'ready' && !statements.length && !issues.length;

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

  const sections = designerSections(capabilities);
  const section = sections.includes(design.section) ? design.section : 'columns';
  const sectionIssues = (item: DesignerSection) => issues.filter((issue) => issue.path === item || issue.path.startsWith(`${item}.`)).length;
  const generalIssues = issues.filter((issue) => ['columns', 'indexes', 'foreignKeys', 'triggers'].includes(issue.path));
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
  const setUnique = (unique: boolean) => {
    if (!selectedColumn) return;
    if (!capabilities.indexes) { dispatch({ type: 'COLUMN_CHANGED', columnId: selectedColumn.id, patch: { unique } }); return; }
    dispatch(unique ? { type: 'COLUMN_UNIQUE_SET', columnId: selectedColumn.id, unique: true, index: emptyIndex(crypto.randomUUID(), capabilities.indexes.defaultType, {
      name: `${selectedColumn.name || 'column'}_UNIQUE`, unique: true, constraint: capabilities.indexes.uniqueConstraints,
      columns: [{ columnId: selectedColumn.id, descending: false, length: null }] }) } : { type: 'COLUMN_UNIQUE_SET', columnId: selectedColumn.id, unique: false });
  };

  return <div className="designer-scroll console-scroll">
    <section className="designer-header" aria-label="Table">
      <Table2 size={30} className="designer-icon" aria-hidden="true" />
      <fieldset className="designer-header-fields" disabled={readOnly}>
        <Field label="Table name" messages={byPath.get('name')}>{(props) =>
          <input {...props} type="text" spellCheck={false} maxLength={capabilities.maxIdentifierLength * 4} value={draft.name}
            onChange={(event) => dispatch({ type: 'TABLE_CHANGED', patch: { name: event.target.value } })} />}</Field>
        <Field label="Schema" hint={targetHint} messages={byPath.get('schema')}>{(props) =>
          <input {...props} type="text" value={target.schema} readOnly />}</Field>
        {capabilities.tableComments && <Field label="Comment" messages={byPath.get('comment')}>{(props) =>
          <input {...props} type="text" maxLength={capabilities.maxTableComment} value={draft.comment}
            onChange={(event) => dispatch({ type: 'TABLE_CHANGED', patch: { comment: event.target.value } })} />}</Field>}
      </fieldset>
      {dirty && <span className="designer-dirty" role="status">Unsaved changes</span>}
    </section>
    {banner}
    {capabilities.warnings.map((warning) => <p key={warning} className="designer-warning" role="status">{warning}</p>)}
    {(draft.origin?.notes as string[] | undefined)?.map((note) => <p key={note} className="designer-warning" role="status">{note}</p>)}
    {generalIssues.map((issue) => <p key={issue.path + issue.message} className="field-error">{issue.message}</p>)}

    <div className="designer-tabs" role="tablist" aria-label="Table designer sections" onKeyDown={onTabKey}>
      {sections.map((item) => {
        const count = sectionIssues(item);
        return <button key={item} type="button" role="tab" data-section={item} id={`${documentId}-${item}-tab`} aria-controls={`${documentId}-${item}-panel`}
          aria-selected={item === section} tabIndex={item === section ? 0 : -1} onClick={() => dispatch({ type: 'SECTION_SELECTED', section: item })}>
          {SECTION_LABELS[item]}{count > 0 && <span className="section-issues" aria-label={`${count} ${count === 1 ? 'problem' : 'problems'}`}>{count}</span>}
        </button>;
      })}
    </div>
    <div className="designer-panel" role="tabpanel" id={`${documentId}-${section}-panel`} aria-labelledby={`${documentId}-${section}-tab`}>
      {section === 'columns' && <>
        <ColumnGrid design={design} capabilities={capabilities} issues={byPath} selectedId={selected} readOnly={readOnly}
          onSelect={setSelected} dispatch={dispatch} onDelete={requestDelete} onTypeError={onTypeError} />
        <Splitter height={design.layout.detailsHeight} onResize={(height) => dispatch({ type: 'LAYOUT_CHANGED', patch: { detailsHeight: height } })} />
        <div className="details-pane" style={design.layout.detailsHeight ? { height: design.layout.detailsHeight } : undefined}>
          <ColumnDetails column={selectedColumn} position={draft.columns.findIndex((column) => column.id === selected)} count={draft.columns.length}
            unique={selectedColumn ? isUniqueColumn(draft, selectedColumn) : false} onUnique={setUnique}
            canMove={(offset) => Boolean(selectedColumn) && canMoveColumn(design, reorder, selectedColumn!.id, offset)}
            capabilities={capabilities} issues={byPath} readOnly={readOnly} dispatch={dispatch} onDelete={requestDelete} onTypeError={onTypeError} />
        </div>
      </>}
      {section === 'indexes' && capabilities.indexes && <IndexesSection {...sectionProps} />}
      {section === 'foreignKeys' && capabilities.foreignKeys && <ForeignKeysSection {...sectionProps} references={references} />}
      {section === 'triggers' && capabilities.triggers && <TriggersSection {...sectionProps} documentId={documentId} language={dialect.language} />}
      {section === 'partitioning' && capabilities.partitioning && <PartitioningSection {...sectionProps} />}
      {section === 'options' && <OptionsSection {...sectionProps} />}
    </div>

    {showPreview && <section className="designer-preview" aria-label="Generated SQL">
      <h2 className="designer-section-title">Generated SQL <small>read-only</small></h2>
      {plan.status === 'ready' && statements.length && current
        ? <div className="designer-preview-editor"><CodeEditor documentId={`${documentId}:preview`} documentIds={[`${documentId}:preview`]}
          value={plan.script} label={`Generated SQL for ${draft.name || 'the table'}`} settings={settings} readOnly
          completion={noCompletion} onChange={ignore} onRun={ignore} onFormat={ignore} onCursor={ignore} language={dialect.language} /></div>
        : <p className="sql-editor-empty">{design.created ? 'The table has been created.' : unchanged ? 'Nothing has changed.' : 'Fix the problems above to see the SQL.'}</p>}
    </section>}
    {output}
    {confirming && <Modal title="Delete this column?" onClose={() => setConfirming(null)} description={`It is still used: ${confirming.reasons.join('; ')}.`}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep it</button>
        <button type="button" className="run-button danger-button" onClick={() => { const { columnId } = confirming; setConfirming(null); remove(columnId); }}>Delete column</button>
      </div>
    </Modal>}
  </div>;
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
