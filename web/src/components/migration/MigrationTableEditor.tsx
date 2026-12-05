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

import { useCallback, useEffect, useMemo, useReducer, useState } from 'react';
import { CircleAlert, CircleCheck, Eye, EyeOff, LoaderCircle, RotateCcw } from 'lucide-react';
import { migrationsApi, type EndpointSpec } from '../../api/migrationsApi';
import { useConnections } from '../../hooks/useConnections';
import type { TableDesignerCapabilities, TableDraft } from '../../models/tableDesigner';
import { dialectFor } from '../../sql/dialects';
import { isDirty, newTableDesign, normalizeDraft, tableDesignReducer, type TableDesign } from '../../tableDesigner/design';
import { usePlan, type Planner } from '../../tableDesigner/hooks';
import { DesignerBody, designerStatus } from '../table-designer/DesignerBody';
import type { ReferenceSource } from '../table-designer/sections';
import { Modal } from '../ui/Modal';

interface MigrationTableEditorProps {
  projectId: string;
  targetName: string;
  target: EndpointSpec;
  draft: TableDraft;
  /** The other converted tables as the target gets them, for foreign keys and their checks. */
  others: TableDraft[];
  onApply: (draft: TableDraft) => void;
  onClose: () => void;
}

function initialDesign(projectId: string, targetName: string, draft: TableDraft): TableDesign {
  const fresh = newTableDesign({ connectionId: `migration:${projectId}`, connectionName: targetName, schema: draft.schema },
    crypto.randomUUID(), crypto.randomUUID());
  const normalized = normalizeDraft(draft);
  return { ...fresh, draft: normalized, initial: normalized };
}

/**
 * The shared table designer on a converted table: the target's plugin supplies types and validation (live catalog when
 * the target is connected), and Apply records the edit in the project. Nothing runs against a database.
 */
export function MigrationTableEditor({ projectId, targetName, target, draft, others, onApply, onClose }: MigrationTableEditorProps) {
  const [design, dispatch] = useReducer(tableDesignReducer, undefined, () => initialDesign(projectId, targetName, draft));
  const [capabilities, setCapabilities] = useState<{ ready: TableDesignerCapabilities } | { error: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [typeErrors, setTypeErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [showPreview, setShowPreview] = useState(false);
  const [confirming, setConfirming] = useState<'revert' | 'close' | null>(null);
  const { state: { plugins } } = useConnections();
  const dialect = dialectFor(plugins.find((plugin) => plugin.id === target.engine || plugin.aliases.includes(target.engine)));
  const targetKey = JSON.stringify(target);

  useEffect(() => {
    let active = true;
    migrationsApi.targetCapabilities(JSON.parse(targetKey) as EndpointSpec).then(
      (response) => { if (active) setCapabilities(response.type === 'capabilities' ? { ready: response.capabilities } : { error: response.error.message }); },
      (error: unknown) => { if (active) setCapabilities({ error: error instanceof Error ? error.message : 'The target capabilities could not be read.' }); });
    return () => { active = false; };
  }, [targetKey, attempt]);

  const ready = capabilities && 'ready' in capabilities ? capabilities.ready : null;
  const planner = useCallback<Planner>((current, _original, signal) => migrationsApi.targetPlan(JSON.parse(targetKey) as EndpointSpec, current, others, signal),
    [targetKey, others]);
  const { plan, current } = usePlan(planner, design.draft, Boolean(ready));
  const issues = plan.status === 'ready' ? plan.issues : [];
  const dirty = isDirty(design);
  const canApply = current && plan.status === 'ready' && !issues.length && typeErrors.size === 0 && dirty;
  const references = useMemo<ReferenceSource>(() => {
    const schemas = new Map<string, { name: string; columns: { name: string; type: string }[] }[]>();
    for (const table of others) {
      schemas.set(table.schema, [...schemas.get(table.schema) ?? [], { name: table.name, columns: table.columns.map((column) => ({ name: column.name, type: column.typeId ?? '' })) }]);
    }
    return { kind: 'model', schemas: [...schemas].map(([name, tables]) => ({ name, tables })) };
  }, [others]);
  const onTypeError = (key: string, message: string | null) => setTypeErrors((errors) => {
    if ((errors.get(key) ?? null) === message) return errors;
    const next = new Map(errors);
    if (message) next.set(key, message); else next.delete(key);
    return next;
  });
  const requestClose = () => { if (dirty) setConfirming('close'); else onClose(); };
  const title = `Edit ${draft.schema}.${draft.name} for the target`;

  return <Modal title={title} onClose={requestClose} panelClassName="migration-editor-panel"
    description="Changes are kept in the project and survive converting again. Nothing is executed.">
    {!ready ? <div className="designer-message" role={capabilities && 'error' in capabilities ? 'alert' : 'status'}>
      {capabilities && 'error' in capabilities ? <><CircleAlert size={18} /><p>{capabilities.error}</p>
        <button type="button" className="secondary-button" onClick={() => { setCapabilities(null); setAttempt((value) => value + 1); }}>Retry</button></>
        : <><LoaderCircle size={18} className="spin" /><p>Reading what the target supports…</p></>}
    </div> : <section className="model-designer table-designer migration-table-editor" aria-label={title}>
      <DesignerBody documentId={`migration-designer-${projectId}-${draft.schema}-${draft.name}`} design={design} capabilities={ready} plan={plan}
        current={current} readOnly={false} dialect={dialect} dispatch={dispatch} onTypeError={onTypeError}
        targetHint={`On ${targetName} · ${ready.dialect} ${ready.serverVersion}`} references={references} showPreview={showPreview} />
      <footer className="designer-footer">
        <span className="designer-status" role="status">{(() => {
          const status = designerStatus({ design, plan, current, typeErrors: typeErrors.size, unchanged: false, applyLabel: dirty ? 'Ready to apply' : 'No changes' });
          return <>{status.icon} {status.text}</>;
        })()}</span>
        <button type="button" className="secondary-button" aria-pressed={showPreview} onClick={() => setShowPreview((value) => !value)}>
          {showPreview ? <EyeOff size={13} /> : <Eye size={13} />} Preview SQL</button>
        <button type="button" className="secondary-button" disabled={!dirty} onClick={() => setConfirming('revert')}><RotateCcw size={13} /> Revert</button>
        <button type="button" className="secondary-button" onClick={requestClose}>Cancel</button>
        <button type="button" className="run-button" disabled={!canApply} onClick={() => onApply(design.draft)}><CircleCheck size={13} /> Apply</button>
      </footer>
    </section>}
    {confirming === 'revert' && <Modal title="Revert the table?" description="Changes since the editor opened are discarded." onClose={() => setConfirming(null)}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep editing</button>
        <button type="button" className="run-button" onClick={() => { setConfirming(null); dispatch({ type: 'DESIGN_RESET' }); }}>Revert</button>
      </div>
    </Modal>}
    {confirming === 'close' && <Modal title="Discard changes to this table?" description="The project is not changed until you apply." onClose={() => setConfirming(null)}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep editing</button>
        <button type="button" className="run-button danger-button" onClick={() => { setConfirming(null); onClose(); }}>Discard</button>
      </div>
    </Modal>}
  </Modal>;
}
