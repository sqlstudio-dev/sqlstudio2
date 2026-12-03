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

import { useCallback, useMemo, useReducer, useState } from 'react';
import { CircleAlert, CircleCheck, Eye, EyeOff, LoaderCircle, RotateCcw } from 'lucide-react';
import { modelsApi } from '../../api/modelsApi';
import { useConnections } from '../../hooks/useConnections';
import type { ModelDocument } from '../../models/modeling';
import type { TableDraft } from '../../models/tableDesigner';
import { tableNameProblem } from '../../modeling/diagram';
import { referencedDrafts } from '../../modeling/relationships';
import { dialectFor } from '../../sql/dialects';
import { isDirty, newTableDesign, normalizeDraft, tableDesignReducer, type TableDesign } from '../../tableDesigner/design';
import { useOfflineCapabilities, usePlan, type Planner } from '../../tableDesigner/hooks';
import { Modal } from '../ui/Modal';
import { DesignerBody, designerStatus } from '../table-designer/DesignerBody';
import type { ReferenceSource } from '../table-designer/sections';

interface ModelTableDesignerProps {
  model: ModelDocument;
  schemaId: string;
  /** The table being edited, or null for a new one. */
  tableId: string | null;
  definition: TableDraft | null;
  onApply: (definition: TableDraft) => void;
  onClose: () => void;
}

function initialDesign(model: ModelDocument, schemaName: string, definition: TableDraft | null): TableDesign {
  const target = { connectionId: `model:${model.model.id}`, connectionName: model.model.name, schema: schemaName };
  const fresh = newTableDesign(target, crypto.randomUUID(), crypto.randomUUID());
  if (!definition) return fresh;
  // Offline, the definition is the baseline: Revert returns to it and the plan shows the CREATE it describes.
  const draft = normalizeDraft({ ...definition, schema: schemaName });
  return { ...fresh, draft, initial: draft };
}

/**
 * The shared table designer in offline mode: the model's target plugin supplies types, sections and validation without a
 * server, and Apply changes the model only. Nothing runs against a database; the SQL preview shows what the plugin would
 * generate.
 */
export function ModelTableDesigner({ model, schemaId, tableId, definition, onApply, onClose }: ModelTableDesignerProps) {
  const schema = model.schemas.find((item) => item.id === schemaId)!;
  const [design, dispatch] = useReducer(tableDesignReducer, undefined, () => initialDesign(model, schema.name, definition));
  const { plugin: engine, version } = model.model.engine;
  const [capabilitiesState, retry] = useOfflineCapabilities(engine, version);
  const capabilities = capabilitiesState.status === 'ready' ? capabilitiesState.capabilities : null;
  // The model tables the draft's foreign keys reference go along, so the plugin checks column compatibility offline.
  const planner = useCallback<Planner>((draft, original) => modelsApi.planTable(engine, version, draft, original, referencedDrafts(model, draft)), [engine, version, model]);
  const { plan, current } = usePlan(planner, design.draft, Boolean(capabilities));
  const { state: { plugins } } = useConnections();
  const dialect = dialectFor(plugins.find((item) => item.id === engine));
  const [typeErrors, setTypeErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [showPreview, setShowPreview] = useState(false);
  const [confirming, setConfirming] = useState<'revert' | 'close' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const dirty = isDirty(design);
  const issues = plan.status === 'ready' ? plan.issues : [];
  const nameProblem = tableNameProblem(model, schemaId, design.draft.name, tableId);
  const canApply = current && plan.status === 'ready' && !issues.length && typeErrors.size === 0 && !nameProblem && (dirty || !tableId);

  // Foreign keys reference the model's own tables (their columns as declared), never a server.
  const references = useMemo<ReferenceSource>(() => ({ kind: 'model', schemas: model.schemas.map((item) => ({
    name: item.name, tables: item.tables.filter((table) => table.id !== tableId).map((table) => ({
      name: table.definition.name, columns: table.definition.columns.map((column) => ({ name: column.name, type: column.typeId ?? '' })) })) })) }), [model, tableId]);

  const onTypeError = (key: string, message: string | null) => setTypeErrors((errors) => {
    if ((errors.get(key) ?? null) === message) return errors;
    const next = new Map(errors);
    if (message) next.set(key, message); else next.delete(key);
    return next;
  });
  const apply = () => {
    if (nameProblem) { setProblem(nameProblem); return; }
    onApply({ ...design.draft, schema: schema.name });
  };
  const requestClose = () => { if (dirty) setConfirming('close'); else onClose(); };

  const title = tableId ? `Edit ${definition?.name ?? 'table'}` : 'New table';
  if (!capabilities) {
    return <section className="model-designer" aria-label={title}>
      <div className="designer-message" role={capabilitiesState.status === 'error' ? 'alert' : 'status'}>
        {capabilitiesState.status === 'error' ? <><CircleAlert size={18} /><p>{capabilitiesState.message}</p>
          <button type="button" className="secondary-button" onClick={retry}>Retry</button>
          <button type="button" className="secondary-button" onClick={onClose}>Close</button></>
          : <><LoaderCircle size={18} className="spin" /><p>Reading what {engine} {version} supports…</p></>}
      </div>
    </section>;
  }
  const status = problem || nameProblem
    ? { icon: <CircleAlert size={14} />, text: problem ?? nameProblem! }
    : designerStatus({ design, plan, current, typeErrors: typeErrors.size, unchanged: false, applyLabel: dirty || !tableId ? 'Ready to apply to the model' : 'No changes' });

  return <section className="model-designer table-designer" aria-label={title}>
    <DesignerBody documentId={`model-designer-${tableId ?? 'new'}`} design={design} capabilities={capabilities} plan={plan} current={current}
      readOnly={false} dialect={dialect} dispatch={(action) => { setProblem(null); dispatch(action); }} onTypeError={onTypeError}
      targetHint={`In model ${model.model.name} · ${capabilities.dialect} ${capabilities.serverVersion} (offline)`} references={references} showPreview={showPreview} />
    <footer className="designer-footer">
      <span className="designer-status" role="status">{status.icon} {status.text}</span>
      <button type="button" className="secondary-button" aria-pressed={showPreview} onClick={() => setShowPreview((value) => !value)}>
        {showPreview ? <EyeOff size={13} /> : <Eye size={13} />} Preview SQL</button>
      <button type="button" className="secondary-button" disabled={!dirty} onClick={() => setConfirming('revert')}><RotateCcw size={13} /> Revert</button>
      <button type="button" className="secondary-button" onClick={requestClose}>Cancel</button>
      <button type="button" className="run-button" disabled={!canApply} onClick={apply}><CircleCheck size={13} /> Apply</button>
    </footer>
    {confirming === 'revert' && <Modal title="Revert the table?" description="Changes since the designer opened are discarded." onClose={() => setConfirming(null)}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep editing</button>
        <button type="button" className="run-button" onClick={() => { setConfirming(null); dispatch({ type: 'DESIGN_RESET' }); }}>Revert</button>
      </div>
    </Modal>}
    {confirming === 'close' && <Modal title="Discard changes to this table?" description="The model is not changed until you apply." onClose={() => setConfirming(null)}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep editing</button>
        <button type="button" className="run-button danger-button" onClick={() => { setConfirming(null); onClose(); }}>Discard</button>
      </div>
    </Modal>}
  </section>;
}
