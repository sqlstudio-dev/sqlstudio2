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

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ReactFlowProvider, useReactFlow } from '@xyflow/react';
import {
  ArrowDownToLine, ArrowUpToLine, Crosshair, Download, Eye, EyeOff, Grid3x3, Hand, Layers, Maximize2, MousePointer2, Network, Pencil, Plus, Redo2, Save, Search,
  Spline, SquarePlus as TablePlusIcon, Star, StickyNote, Tag, Trash2, Undo2,
} from 'lucide-react';
import type { ModelDiagram, ModelDocument, ModelEngine } from '../../models/modeling';
import { shortcutTitle } from '../../host/shortcuts';
import { useConnections } from '../../hooks/useConnections';
import { getEditorSettings } from '../../editor/persistence';
import { useModeling } from '../../modeling/ModelingContext';
import {
  addDiagram, addSchema, modelCounts, removeDiagram, removeSchema, renameDiagram, renameSchema, setDefaultSchema, updateInfo, type CommandResult,
} from '../../modeling/modelCommands';
import {
  addTable, deleteTable, findTable, movePlacements, PLACEMENT_COLORS, placeTable, referencingKeys, removePlacements, tablePlacementCount, tablePlacements,
  updatePlacement, updateTable,
} from '../../modeling/diagram';
import {
  addLayer, addNote, LAYER_COLORS, layerPlacements, NOTE_COLORS, NOTE_FONT_SIZES, notePlacements, resizeAnnotation, stackLayer, updateAnnotation,
  type LayerPatch, type LayerPlacement, type NotePatch, type NotePlacement,
} from '../../modeling/annotations';
import { copySelection, modelClipboard, pasteClipboard, type ModelClipboard } from '../../modeling/clipboard';
import { arrangeDiagram } from '../../modeling/layout';
import {
  applyRelationship, createJunction, deleteRelationship, diagramRoutes, modelRelationships, setRoute, type Relationship, type RelationshipKind,
} from '../../modeling/relationships';
import { isModelDirty, type ModelTab } from '../../modeling/modelingReducer';
import { useOfflineCapabilities } from '../../tableDesigner/hooks';
import { dialectFor } from '../../sql/dialects';
import { Modal } from '../ui/Modal';
import { DiagramCanvas, TABLE_DRAG_TYPE, type AnnotationAction, type CanvasTool, type EdgeAction } from './DiagramCanvas';
import { downloadModel } from './ModelingHome';
import { DiagramImageDialog } from './DiagramImageDialog';
import { ModelEngineeringDialog } from './ModelEngineeringDialog';
import { ModelTableDesigner } from './ModelTableDesigner';
import { ArrangeDialog, JunctionDialog, RelationshipDialog, type RelationshipRequest } from './RelationshipDialogs';

const TablePlus = TablePlusIcon;

const LAYOUT_KEY = 'endless.modeling.layout';
interface ViewLayout { navigator: number; inspector: number }
function storedLayout(): ViewLayout {
  try {
    const value = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null') as Partial<ViewLayout> | null;
    return { navigator: Math.min(480, Math.max(180, Number(value?.navigator) || 250)), inspector: Math.min(480, Math.max(200, Number(value?.inspector) || 260)) };
  } catch { return { navigator: 250, inspector: 260 }; }
}
const activeDiagramKey = (modelId: string) => `endless.modeling.diagram:${modelId}`;

type Designing = { schemaId: string; tableId: string | null; at: { x: number; y: number } | null };
/** How the relationship tool creates: the cardinality, whether identifying, and whether to use existing child columns. */
interface RelateMode { kind: RelationshipKind; identifying: boolean; useExisting: boolean }
type Apply = (result: CommandResult, group?: string) => boolean;
/** How far each paste of the same copy lands from the last. */
const PASTE_OFFSET = 32;
const TOOL_KEYS: Record<string, CanvasTool> = { v: 'select', h: 'pan', t: 'add-table', n: 'add-note', l: 'add-layer', r: 'relate' };

/** Whether a key event comes from somewhere that handles keys itself: a field, an editor or a dialog. */
const typingTarget = (event: KeyboardEvent) => {
  const target = event.target instanceof Element ? event.target : null;
  return Boolean(target?.closest('input, textarea, select, [contenteditable="true"], .cm-editor, [role="dialog"]'));
};

/**
 * One open model: navigator, diagram canvas and inspector, with the model's properties in Overview. Every change is an
 * undoable model edit; Save (Ctrl/Cmd+S), Save As (Ctrl/Cmd+Shift+S) and Close. Nothing here touches a database.
 */
export function ModelDocumentView(props: { tab: ModelTab; engines: ModelEngine[]; onCloseRequest: () => void }) {
  return <ReactFlowProvider><ModelWorkspace {...props} /></ReactFlowProvider>;
}

function ModelWorkspace({ tab, engines, onCloseRequest }: { tab: ModelTab; engines: ModelEngine[]; onCloseRequest: () => void }) {
  const { actions } = useModeling();
  const { state: { plugins } } = useConnections();
  const flow = useReactFlow();
  const { document } = tab;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [savingAs, setSavingAs] = useState(false);
  const centerPanel = useRef<HTMLDivElement>(null);
  const [exportCanvas, setExportCanvas] = useState<HTMLElement | null>(null);
  const [engineering, setEngineering] = useState<'validate' | 'forward' | null>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<'diagram' | 'overview'>('diagram');
  const [tool, setToolState] = useState<CanvasTool>('select');
  const [relateMode, setRelateMode] = useState<RelateMode>({ kind: '1:N', identifying: false, useExisting: false });
  const [relatePick, setRelatePick] = useState<string | null>(null);
  // Each view starts from the Settings defaults; the toolbar toggles change only this view.
  const [snap, setSnap] = useState(() => getEditorSettings().snapToGrid);
  const [showLabels, setShowLabels] = useState(() => getEditorSettings().relationshipNames);
  const [selected, setSelected] = useState<string[]>([]);
  const [designing, setDesigning] = useState<Designing | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [relationship, setRelationship] = useState<RelationshipRequest | null>(null);
  const [junction, setJunction] = useState<{ left: string; right: string } | null>(null);
  const [arranging, setArranging] = useState(false);
  const [layout, setLayout] = useState<ViewLayout>(storedLayout);
  const [diagramId, setDiagramId] = useState<string>(() => {
    try { const stored = localStorage.getItem(activeDiagramKey(document.model.id)); if (document.diagrams.some((item) => item.id === stored)) return stored!; } catch { /* default below */ }
    return document.diagrams[0].id;
  });
  const pastes = useRef<{ copied: ModelClipboard | null; count: number }>({ copied: null, count: 0 });
  const diagram = document.diagrams.find((item) => item.id === diagramId) ?? document.diagrams[0];
  const dirty = isModelDirty(tab);
  const engine = engines.find((item) => item.id === document.model.engine.plugin);
  const version = engine?.versions.find((item) => item.id === document.model.engine.version);
  const [capabilitiesState] = useOfflineCapabilities(document.model.engine.plugin, document.model.engine.version);
  const capabilities = capabilitiesState.status === 'ready' ? capabilitiesState.capabilities : null;
  const types = useMemo(() => capabilities?.dataTypes ?? [], [capabilities]);
  const relationships = useMemo(() => modelRelationships(document), [document]);

  useEffect(() => { try { localStorage.setItem(activeDiagramKey(document.model.id), diagram.id); } catch { /* convenience only */ } }, [document.model.id, diagram.id]);
  useEffect(() => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* convenience only */ } }, [layout]);

  const setTool = (next: CanvasTool) => { setToolState(next); setRelatePick(null); };
  const apply: Apply = (result, group) => {
    if ('error' in result) { setError(result.error); return false; }
    setError(null);
    actions.edit(tab.key, result.document, group);
    return true;
  };
  const save = async () => {
    setBusy(true);
    const failure = await actions.save(tab.key);
    setBusy(false);
    setError(failure);
    if (!failure) setNotice(`Saved ${tab.path}.`);
  };
  /** The flow position at the middle of the visible canvas, for tables placed from the navigator. */
  const center = () => {
    const box = window.document.querySelector('.diagram-canvas')?.getBoundingClientRect();
    return box ? flow.screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 }) : { x: 0, y: 0 };
  };
  const place = (tableId: string, at?: { x: number; y: number }) => {
    const { x, y } = at ?? center();
    const placementId = crypto.randomUUID();
    if (apply(placeTable(document, diagram.id, placementId, tableId, x, y))) setSelected([placementId]);
  };
  const locate = (tableId: string) => {
    const placement = tablePlacements(diagram).find((item) => item.objectId === tableId);
    if (!placement) return;
    setSelected([placement.id]);
    void flow.setCenter(placement.x + 120, placement.y + 60, { zoom: Math.max(flow.getZoom(), 0.8), duration: 200 });
  };
  const editTable = (tableId: string) => { const found = findTable(document, tableId); if (found) setDesigning({ schemaId: found.schema.id, tableId, at: null }); };
  const defaultSchemaId = document.schemas.find((item) => item.name === document.model.defaultSchema)?.id ?? document.schemas[0].id;
  const tableOf = (placementId: string) => tablePlacements(diagram).find((placement) => placement.id === placementId)?.objectId ?? null;
  // Agent reads share the active diagram and what is selected on it.
  useEffect(() => {
    actions.shareView(tab.key, { diagramId: diagram.id, selected });
    return () => actions.shareView(tab.key, null);
  }, [actions, tab.key, diagram.id, selected]);
  const allPlacementIds = () => diagram.placements.flatMap((item) => item.kind !== 'route' && typeof item.id === 'string' ? [item.id] : []);
  const undoable = !designing && view === 'diagram';

  const placeAt = (placing: CanvasTool, x: number, y: number) => {
    const id = crypto.randomUUID();
    if (placing === 'add-table') { setDesigning({ schemaId: defaultSchemaId, tableId: null, at: { x, y } }); return; }
    const done = placing === 'add-note' ? apply(addNote(document, diagram.id, id, x, y))
      : apply(addLayer(document, diagram.id, id, { x, y, width: 480, height: 320 }, `Layer ${layerPlacements(diagram).length + 1}`));
    if (done) { setSelected([id]); setTool('select'); }
  };
  const pickForRelationship = (placementId: string) => {
    const tableId = tableOf(placementId);
    if (!tableId) return;
    if (!relatePick) { setRelatePick(placementId); setSelected([placementId]); return; }
    const first = tableOf(relatePick);
    setRelatePick(null);
    if (!first) return;
    if (relateMode.kind === 'N:M') setJunction({ left: first, right: tableId });
    else setRelationship({ mode: 'create', parentTableId: first, childTableId: tableId, oneToOne: relateMode.kind === '1:1', identifying: relateMode.identifying, useExisting: relateMode.useExisting });
  };
  const deleteSelection = (placementIds: string[], relationshipIds: string[]) => {
    let result: CommandResult = removePlacements(document, diagram.id, placementIds);
    for (const id of relationshipIds) {
      const found = relationships.find((item) => item.id === id);
      if (found && 'document' in result) result = deleteRelationship(result.document, found.childTableId, id);
    }
    if (apply(result)) setSelected([]);
  };
  const edgeAction = (target: Relationship, action: EdgeAction) => {
    if (action === 'edit') setRelationship({ mode: 'edit', childTableId: target.childTableId, keyId: target.id });
    else if (action === 'reset-route') apply(setRoute(document, diagram.id, target.id, []));
    else if (apply(deleteRelationship(document, target.childTableId, target.id))) setSelected((current) => current.filter((id) => id !== target.id));
  };
  const annotationAction = (id: string, action: AnnotationAction) => {
    const item = diagram.placements.find((placement) => placement.id === id);
    if (!item) return;
    if (action === 'lock') apply(updateAnnotation(document, diagram.id, id, { locked: item.locked !== true }));
    else if (action === 'hide') apply(updateAnnotation(document, diagram.id, id, { hidden: item.hidden !== true }));
    else if (action === 'delete') { if (apply(removePlacements(document, diagram.id, [id]))) setSelected([]); }
    else apply(stackLayer(document, diagram.id, id, action));
  };
  const paste = (copied: ModelClipboard | null) => {
    if (!copied) return;
    if (pastes.current.copied !== copied) pastes.current = { copied, count: 0 };
    pastes.current.count += 1;
    const result = pasteClipboard(document, diagram.id, copied, PASTE_OFFSET * pastes.current.count);
    if (apply(result) && result.placementIds) setSelected(result.placementIds);
  };
  const copy = () => {
    const copied = copySelection(document, diagram.id, selected);
    if (copied) modelClipboard.write(copied);
    return copied;
  };
  const arrange = (options: Parameters<typeof arrangeDiagram>[3], selectionOnly: boolean) => {
    const sizes = new Map(flow.getNodes().map((node) => [node.id, { width: node.measured?.width ?? node.width ?? 240, height: node.measured?.height ?? node.height ?? 120 }]));
    const result = arrangeDiagram(document, diagram.id, sizes, options, selectionOnly ? selected : null);
    if ('error' in result) return result.error;
    apply(result);
    window.setTimeout(() => void flow.fitView({ padding: 0.2, duration: 200 }), 50);
    return null;
  };

  // Shortcuts while this model is shown, except while typing in a field, an editor or a dialog: Ctrl/Cmd+S saves and
  // Ctrl/Cmd+Shift+S saves as; Ctrl/Cmd+Z undoes, Ctrl/Cmd+Shift+Z and Ctrl+Y redo; Ctrl/Cmd+A, C, V and D select all,
  // copy, paste and duplicate; V, H, T, N, L and R pick tools and Escape cancels a tool, then the selection.
  const shortcuts = useRef({ save, saveAs: () => setSavingAs(true), undo: () => actions.undo(tab.key), redo: () => actions.redo(tab.key),
    selectAll: () => setSelected(allPlacementIds()), copy, paste: () => paste(modelClipboard.read()), duplicate: () => paste(copySelection(document, diagram.id, selected)),
    escape: () => undefined as void, setTool, active: undoable });
  useEffect(() => {
    shortcuts.current = { save, saveAs: () => setSavingAs(true), undo: () => actions.undo(tab.key), redo: () => actions.redo(tab.key),
      selectAll: () => setSelected(allPlacementIds()), copy, paste: () => paste(modelClipboard.read()), duplicate: () => paste(copySelection(document, diagram.id, selected)),
      escape: () => { if (tool !== 'select' || relatePick) setTool('select'); else setSelected([]); }, setTool, active: undoable };
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const handlers = shortcuts.current;
      const command = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (command && key === 's') {
        event.preventDefault();
        if (event.shiftKey) handlers.saveAs(); else void handlers.save();
        return;
      }
      if (typingTarget(event) || event.altKey) return;
      if (command) {
        // Undo, clipboard and selection act on the canvas only, not while the overview or a table designer is shown.
        if (!handlers.active) return;
        const run = key === 'z' ? (event.shiftKey ? handlers.redo : handlers.undo) : key === 'y' ? handlers.redo
          : key === 'a' ? handlers.selectAll : key === 'c' ? handlers.copy : key === 'v' ? handlers.paste : key === 'd' ? handlers.duplicate : null;
        if (run) { event.preventDefault(); run(); }
        return;
      }
      if (key === 'escape') { handlers.escape(); return; }
      const next = TOOL_KEYS[key];
      if (next) handlers.setTool(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const designerTable = designing?.tableId ? findTable(document, designing.tableId) : null;
  const toolsOff = view !== 'diagram' || Boolean(designing);
  const toolButton = (id: CanvasTool, label: string, shortcut: string, icon: ReactNode) =>
    <button type="button" className={`icon-button${tool === id ? ' pressed' : ''}`} aria-pressed={tool === id} aria-label={label} title={`${label} (${shortcut})`}
      onClick={() => setTool(id)} disabled={toolsOff}>{icon}</button>;
  const hint = tool !== 'relate' ? null : relateMode.kind === 'N:M'
    ? relatePick ? 'Click the second table of the many-to-many relationship. Esc cancels.' : 'Click the first table of the many-to-many relationship.'
    : relatePick ? `Click the child table: it gets the foreign key${relateMode.useExisting ? ' on existing columns' : ''}. Esc cancels.`
      : 'Click the parent table, whose key is referenced — or drag from a key row to a row of the child.';

  return <main className="console-main model-document" aria-label={document.model.name}>
    <header className="console-toolbar"><div className="toolbar-left">
      <div className="connection-label"><strong>{document.model.name}</strong><span>{version?.label ?? document.model.engine.plugin} · offline model</span></div>
      <div className="model-tools" role="group" aria-label="History">
        <button type="button" className="icon-button" aria-label="Undo" {...shortcutTitle('Undo ({Ctrl+Z})')} disabled={!tab.past.length || !undoable} onClick={() => actions.undo(tab.key)}><Undo2 size={15} /></button>
        <button type="button" className="icon-button" aria-label="Redo" {...shortcutTitle('Redo ({Ctrl+Shift+Z})')} disabled={!tab.future.length || !undoable} onClick={() => actions.redo(tab.key)}><Redo2 size={15} /></button>
      </div>
      <div className="model-tools" role="group" aria-label="Diagram tools">
        {toolButton('select', 'Select', 'V', <MousePointer2 size={15} />)}
        {toolButton('pan', 'Pan', 'H', <Hand size={15} />)}
        {toolButton('add-table', 'Add Table', 'T', <TablePlus size={15} />)}
        {toolButton('relate', 'Add Relationship', 'R', <Spline size={15} />)}
        {toolButton('add-note', 'Add Note', 'N', <StickyNote size={15} />)}
        {toolButton('add-layer', 'Add Layer', 'L', <Layers size={15} />)}
      </div>
      {tool === 'relate' && !toolsOff && <div className="model-tools relate-options" role="group" aria-label="Relationship options">
        <select aria-label="Relationship kind" value={relateMode.kind} onChange={(event) => { setRelateMode((mode) => ({ ...mode, kind: event.target.value as RelationshipKind })); setRelatePick(null); }}>
          <option value="1:N">1:N</option><option value="1:1">1:1</option><option value="N:M">N:M</option>
        </select>
        <label className="designer-flag"><input type="checkbox" checked={relateMode.identifying} disabled={relateMode.kind === 'N:M'}
          onChange={(event) => setRelateMode((mode) => ({ ...mode, identifying: event.target.checked }))} /> Identifying</label>
        <label className="designer-flag"><input type="checkbox" checked={relateMode.useExisting} disabled={relateMode.kind === 'N:M'}
          onChange={(event) => setRelateMode((mode) => ({ ...mode, useExisting: event.target.checked }))} /> Existing columns</label>
      </div>}
      <div className="model-tools" role="group" aria-label="View">
        <button type="button" className="icon-button" aria-label="Fit diagram" title="Fit diagram" disabled={toolsOff}
          onClick={() => void flow.fitView({ padding: 0.2, duration: 200 })}><Maximize2 size={15} /></button>
        <button type="button" className={`icon-button${snap ? ' pressed' : ''}`} aria-pressed={snap} aria-label="Snap to grid" title="Snap to grid"
          onClick={() => setSnap((value) => !value)}><Grid3x3 size={15} /></button>
        <button type="button" className={`icon-button${showLabels ? ' pressed' : ''}`} aria-pressed={showLabels} aria-label="Relationship names" title="Show relationship names"
          onClick={() => setShowLabels((value) => !value)}><Tag size={15} /></button>
        <button type="button" className="icon-button" aria-label="Auto Arrange" title="Auto Arrange…" disabled={toolsOff} onClick={() => setArranging(true)}><Network size={15} /></button>
      </div>
    </div><div className="toolbar-actions">
      <button type="button" className={`secondary-button${view === 'overview' ? ' pressed' : ''}`} aria-pressed={view === 'overview'}
        onClick={() => setView((value) => value === 'overview' ? 'diagram' : 'overview')}>Overview</button>
      <button type="button" className="run-button" disabled={busy} onClick={() => void save()} {...shortcutTitle('Save ({Ctrl+S})')}><Save size={13} /> Save</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => setSavingAs(true)} {...shortcutTitle('Save As ({Ctrl+Shift+S})')}>Save As…</button>
      <button type="button" className="secondary-button" onClick={() => setEngineering('validate')}>Validate</button>
      <button type="button" className="secondary-button" onClick={() => setEngineering('forward')}>Forward Engineer</button>
      <button type="button" className="secondary-button" onClick={() => downloadModel(document)} title="Download this model, including unsaved changes"><Download size={13} /> Export model</button>
      <button type="button" className="secondary-button" disabled={toolsOff} onClick={() => setExportCanvas(centerPanel.current?.querySelector<HTMLElement>('.diagram-canvas') ?? null)}>Export image</button>
      <button type="button" className="secondary-button" onClick={onCloseRequest}>Close</button>
    </div></header>
    {tab.recovery && <div className="designer-conflict model-banner" role="alert">
      <p>Unsaved changes from {new Date(tab.recovery.savedAt).toLocaleString()} were recovered. Restore them?</p>
      <button type="button" className="secondary-button" onClick={() => actions.resolveRecovery(tab.key, true)}>Restore</button>
      <button type="button" className="secondary-button" onClick={() => actions.resolveRecovery(tab.key, false)}>Discard</button>
    </div>}
    {error && <div className="home-notice error" role="alert">{error}</div>}
    {notice && !error && !dirty && <div className="home-notice" role="status">{notice}</div>}
    <div className="model-body" style={{ gridTemplateColumns: `${layout.navigator}px 5px minmax(0, 1fr) 5px ${layout.inspector}px` }}>
      <ModelNavigator document={document} diagram={diagram} selected={selected} editingTable={Boolean(designing)} onDiagram={(id) => {
        setDiagramId(id); setSelected([]); setTool('select'); setView('diagram');
      }} onLocate={locate}
        onPlace={(tableId) => place(tableId)} onEdit={editTable} onNewTable={(schemaId) => setDesigning({ schemaId, tableId: null, at: center() })}
        onSelectLayer={(id) => setSelected([id])} onToggleLayer={(id) => annotationAction(id, 'hide')} />
      <PanelResizer label="Navigator width" value={layout.navigator} onChange={(value) => setLayout((current) => ({ ...current, navigator: value }))} />
      <div className="model-center" ref={centerPanel}>
        {view === 'overview' ? <ModelOverview document={document} engine={engine} versionLabel={version?.label} apply={apply} />
          : designing ? <ModelTableDesigner key={`${designing.schemaId}:${designing.tableId ?? 'new'}`} model={document} schemaId={designing.schemaId}
            tableId={designing.tableId} definition={designerTable?.table.definition ?? null} onClose={() => setDesigning(null)}
            onApply={(definition) => {
              const applied = designing.tableId ? apply(updateTable(document, designing.tableId, definition))
                : apply(addTable(document, designing.schemaId, crypto.randomUUID(), definition,
                  designing.at ? { diagramId: diagram.id, placementId: crypto.randomUUID(), ...designing.at } : undefined));
              if (applied) { setDesigning(null); setTool('select'); }
            }} />
          : <DiagramCanvas key={diagram.id} document={document} diagram={diagram} types={types} tool={tool} snap={snap} showLabels={showLabels}
            selected={selected} hint={hint} onSelect={setSelected}
            onMove={(moves) => apply(movePlacements(document, diagram.id, moves))}
            onPlaceAt={placeAt} onPlaceTable={(tableId, x, y) => place(tableId, { x, y })} onEditTable={editTable}
            onTableAction={(placement, action) => {
              if (action === 'collapse') apply(updatePlacement(document, diagram.id, placement.id, { collapsed: !placement.collapsed }));
              else if (action === 'lock') apply(updatePlacement(document, diagram.id, placement.id, { locked: !placement.locked }));
              else if (action === 'remove') { if (apply(removePlacements(document, diagram.id, [placement.id]))) setSelected([]); }
              else setDeleting(placement.objectId);
            }}
            onAnnotationAction={annotationAction} onEdgeAction={edgeAction} onDelete={deleteSelection}
            onRelatePick={pickForRelationship}
            onConnect={(parent, child) => {
              const parentTableId = tableOf(parent.placementId);
              const childTableId = tableOf(child.placementId);
              if (parentTableId && childTableId) {
                setRelationship({ mode: 'create', parentTableId, childTableId, oneToOne: false, identifying: false, useExisting: child.columnId !== null,
                  parentColumnId: parent.columnId, childColumnId: child.columnId });
              }
            }}
            onRoute={(keyId, points) => apply(setRoute(document, diagram.id, keyId, points))}
            onResize={(id, box) => apply(resizeAnnotation(document, diagram.id, id, box))}
            onNoteText={(id, text) => apply(updateAnnotation(document, diagram.id, id, { text }))} />}
      </div>
      <PanelResizer label="Inspector width" value={layout.inspector} invert onChange={(value) => setLayout((current) => ({ ...current, inspector: value }))} />
      <ModelInspector document={document} diagram={diagram} relationships={relationships} selected={selected} apply={apply} onEdit={editTable}
        onRemove={(ids) => { if (apply(removePlacements(document, diagram.id, ids))) setSelected([]); }} onDelete={setDeleting}
        onEdgeAction={edgeAction} onAnnotationAction={annotationAction} />
    </div>
    <footer className="console-statusbar"><span>{dirty ? 'Unsaved changes' : 'Saved'}</span>
      <span>{diagram.name} · {tablePlacements(diagram).length} tables placed · {relationships.length} relationships · {tab.path} · revision {tab.saved.model.revision}</span></footer>
    {exportCanvas && <DiagramImageDialog canvas={exportCanvas} name={diagram.name} selection={selected} onClose={() => setExportCanvas(null)} />}
    {deleting && (() => {
      const found = findTable(document, deleting);
      const count = tablePlacementCount(document, deleting);
      const references = referencingKeys(document, deleting).length;
      return found && <Modal title={`Delete table ${found.table.definition.name}?`} onClose={() => setDeleting(null)}
        description={`The table is deleted from the model${count ? ` and removed from ${count} diagram${count === 1 ? '' : 's'}` : ''}${references
          ? `; ${references} foreign key${references === 1 ? '' : 's'} referencing it ${references === 1 ? 'is' : 'are'} deleted (their columns stay)` : ''}. Save the model to keep the change.`}>
        <div className="dialog-actions">
          <button type="button" className="secondary-button" onClick={() => setDeleting(null)}>Cancel</button>
          <button type="button" className="run-button danger-button" onClick={() => { apply(deleteTable(document, deleting)); setDeleting(null); setSelected([]); }}>Delete table</button>
        </div>
      </Modal>;
    })()}
    {relationship && capabilities && <RelationshipDialog document={document} request={relationship} capabilities={capabilities}
      onApply={(spec, ids) => apply(applyRelationship(document, spec, ids))}
      onDelete={relationship.mode === 'edit' ? () => {
        if (apply(deleteRelationship(document, relationship.childTableId, relationship.keyId))) setRelationship(null);
      } : undefined}
      onClose={() => setRelationship(null)} />}
    {junction && <JunctionDialog document={document} leftTableId={junction.left} rightTableId={junction.right} onClose={() => setJunction(null)}
      onCreate={(schemaId, name) => {
        const ends = tablePlacements(diagram).filter((placement) => placement.objectId === junction.left || placement.objectId === junction.right);
        const at = ends.length ? { x: ends.reduce((sum, item) => sum + item.x, 0) / ends.length, y: Math.max(...ends.map((item) => item.y)) + 200 } : center();
        const action = capabilities?.foreignKeys?.defaultAction ?? '';
        const result = createJunction(document, { schemaId, name, leftTableId: junction.left, rightTableId: junction.right, onDelete: action, onUpdate: action,
          placement: { diagramId: diagram.id, ...at } });
        if ('error' in result) return result.error;
        apply(result);
        setTool('select');
        return null;
      }} />}
    {arranging && <ArrangeDialog selectionCount={tablePlacements(diagram).filter((placement) => selected.includes(placement.id)).length}
      onArrange={arrange} onClose={() => setArranging(false)} />}
    {savingAs && <SaveAsDialog path={tab.path} onClose={() => setSavingAs(false)} onSave={async (path, overwrite) => {
      const failure = await actions.saveAs(tab.key, path, overwrite);
      if (!failure) { setSavingAs(false); setNotice(`Saved as ${path}.`); setError(null); }
      return failure;
    }} />}
    {engineering && <ModelEngineeringDialog document={document} generateSql={engineering === 'forward'}
      language={dialectFor(plugins.find((plugin) => plugin.id === document.model.engine.plugin)).language}
      onClose={() => setEngineering(null)}
      onLocate={(id) => {
        setEngineering(null);
        if (findTable(document, id)) {
          setView('diagram');
          locate(id);
          editTable(id);
        } else setView('overview');
      }} />}
  </main>;
}

/** A column edge between panels: drag, or focus it and use the arrow keys. */
function PanelResizer({ label, value, invert = false, onChange }: { label: string; value: number; invert?: boolean; onChange: (value: number) => void }) {
  const start = useRef<{ x: number; value: number } | null>(null);
  const clamp = (next: number) => Math.max(180, Math.min(480, Math.round(next)));
  return <div className="navigator-resizer" role="separator" aria-orientation="vertical" aria-label={label} tabIndex={0} aria-valuenow={value} aria-valuemin={180} aria-valuemax={480}
    onPointerDown={(event) => { event.preventDefault(); start.current = { x: event.clientX, value }; event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={(event) => { if (start.current) onChange(clamp(start.current.value + (event.clientX - start.current.x) * (invert ? -1 : 1))); }}
    onPointerUp={(event) => { start.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }}
    onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      onChange(clamp(value + (event.key === 'ArrowRight' ? 10 : -10) * (invert ? -1 : 1)));
    }} />;
}

/** Diagrams, the model's tables and the diagram's layers; tables show whether this diagram places them, and can be dragged onto the canvas. */
function ModelNavigator({ document, diagram, selected, editingTable, onDiagram, onLocate, onPlace, onEdit, onNewTable, onSelectLayer, onToggleLayer }: {
  document: ModelDocument; diagram: ModelDiagram; selected: string[]; editingTable: boolean; onDiagram: (id: string) => void; onLocate: (tableId: string) => void; onPlace: (tableId: string) => void;
  onEdit: (tableId: string) => void; onNewTable: (schemaId: string) => void; onSelectLayer: (id: string) => void; onToggleLayer: (id: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const placed = new Set(tablePlacements(diagram).map((placement) => placement.objectId));
  const layers = layerPlacements(diagram);
  const text = filter.trim().toLowerCase();
  return <aside className="model-navigator" aria-label="Model navigator">
    <h2 className="designer-section-title">Diagrams</h2>
    <ul className="model-nav-list">
      {document.diagrams.map((item) => <li key={item.id}><button type="button" className={`model-nav-item${item.id === diagram.id ? ' active' : ''}`}
        aria-current={item.id === diagram.id ? 'true' : undefined} disabled={editingTable} onClick={() => onDiagram(item.id)}>{item.name}</button></li>)}
    </ul>
    <h2 className="designer-section-title">Tables</h2>
    <label className="schema-filter"><Search size={13} aria-hidden="true" />
      <input type="search" value={filter} placeholder="Filter tables" aria-label="Filter tables" onChange={(event) => setFilter(event.target.value)} /></label>
    {document.schemas.map((schema) => {
      const tables = schema.tables.filter((table) => !text || table.definition.name.toLowerCase().includes(text));
      return <section key={schema.id} className="model-nav-schema" aria-label={`Schema ${schema.name}`}>
        <div className="model-nav-schema-head"><span>{schema.name}</span>
          <button type="button" className="icon-button" aria-label={`New table in ${schema.name}`} title="New table" onClick={() => onNewTable(schema.id)}><Plus size={13} /></button></div>
        <ul className="model-nav-list">
          {tables.map((table) => <li key={table.id} className="model-nav-table" draggable
            onDragStart={(event) => { event.dataTransfer.setData(TABLE_DRAG_TYPE, table.id); event.dataTransfer.effectAllowed = 'copy'; }}>
            <span className={`placement-dot${placed.has(table.id) ? ' placed' : ''}`} title={placed.has(table.id) ? 'On this diagram' : 'Not on this diagram'} aria-hidden="true" />
            <button type="button" className="model-nav-item" onDoubleClick={() => onEdit(table.id)} onClick={() => placed.has(table.id) && onLocate(table.id)}
              aria-label={`${table.definition.name}, ${placed.has(table.id) ? 'on this diagram' : 'not on this diagram'}`}>{table.definition.name}</button>
            {placed.has(table.id)
              ? <button type="button" className="icon-button" aria-label={`Locate ${table.definition.name}`} title="Locate on diagram" onClick={() => onLocate(table.id)}><Crosshair size={13} /></button>
              : <button type="button" className="icon-button" aria-label={`Place ${table.definition.name} on the diagram`} title="Place on diagram" onClick={() => onPlace(table.id)}><Plus size={13} /></button>}
            <button type="button" className="icon-button" aria-label={`Edit ${table.definition.name}`} title="Edit table" onClick={() => onEdit(table.id)}><Pencil size={13} /></button>
          </li>)}
          {!tables.length && <li className="field-hint model-nav-empty">{text ? 'No matches' : 'No tables'}</li>}
        </ul>
      </section>;
    })}
    {layers.length > 0 && <>
      <h2 className="designer-section-title">Layers</h2>
      <ul className="model-nav-list">
        {[...layers].reverse().map((layer) => <li key={layer.id} className="model-nav-table">
          <span className="placement-dot placed" style={{ background: layer.color, borderColor: layer.color }} aria-hidden="true" />
          <button type="button" className={`model-nav-item${selected.includes(layer.id) ? ' active' : ''}`} onClick={() => onSelectLayer(layer.id)}>{layer.title || 'Layer'}</button>
          <button type="button" className="icon-button" aria-label={`${layer.hidden ? 'Show' : 'Hide'} layer ${layer.title}`} title={layer.hidden ? 'Show' : 'Hide'}
            aria-pressed={!layer.hidden} onClick={() => onToggleLayer(layer.id)}>{layer.hidden ? <EyeOff size={13} /> : <Eye size={13} />}</button>
        </li>)}
      </ul>
    </>}
  </aside>;
}

const inspector = (title: string, children: ReactNode) => <aside className="model-inspector" aria-label="Inspector"><h2 className="designer-section-title">{title}</h2>{children}</aside>;

/** Properties of what is selected on the diagram: a table and its placement, a relationship, a note, a layer, or the diagram. */
function ModelInspector({ document, diagram, relationships, selected, apply, onEdit, onRemove, onDelete, onEdgeAction, onAnnotationAction }: {
  document: ModelDocument; diagram: ModelDiagram; relationships: Relationship[]; selected: string[]; apply: Apply;
  onEdit: (tableId: string) => void; onRemove: (ids: string[]) => void; onDelete: (tableId: string) => void;
  onEdgeAction: (relationship: Relationship, action: EdgeAction) => void; onAnnotationAction: (id: string, action: AnnotationAction) => void;
}) {
  const placementIds = new Set(diagram.placements.map((item) => String(item.id)));
  const chosen = selected.filter((id) => placementIds.has(id) || relationships.some((item) => item.id === id));
  if (chosen.length > 1) {
    const removable = chosen.filter((id) => placementIds.has(id));
    return inspector(`${chosen.length} objects selected`, removable.length > 0 &&
      <button type="button" className="secondary-button" onClick={() => onRemove(removable)}>Remove from diagram</button>);
  }
  const id = chosen[0];
  const relationship = relationships.find((item) => item.id === id);
  if (relationship) return <RelationshipInspector document={document} diagram={diagram} relationship={relationship} onAction={onEdgeAction} />;
  const note = notePlacements(diagram).find((item) => item.id === id);
  if (note) return <NoteInspector note={note} set={(patch, group) => apply(updateAnnotation(document, diagram.id, note.id, patch), group)} onAction={onAnnotationAction} />;
  const layer = layerPlacements(diagram).find((item) => item.id === id);
  if (layer) return <LayerInspector layer={layer} set={(patch, group) => apply(updateAnnotation(document, diagram.id, layer.id, patch), group)} onAction={onAnnotationAction} />;
  const placement = tablePlacements(diagram).find((item) => item.id === id);
  const found = placement ? findTable(document, placement.objectId) : null;
  if (!placement || !found) {
    return inspector('Diagram', <>
      <p className="field-hint">{diagram.name}: {tablePlacements(diagram).length} tables, {notePlacements(diagram).length} notes, {layerPlacements(diagram).length} layers.</p>
      <p className="field-hint">Select a table, relationship, note or layer to see its properties. Double-click a table, or use Add Table, to design one.</p>
    </>);
  }
  const { definition } = found.table;
  const set = (patch: Parameters<typeof updatePlacement>[3], group?: string) => apply(updatePlacement(document, diagram.id, placement.id, patch), group);
  const number = (value: string, fallback: number) => Number.isFinite(Number(value)) && value.trim() !== '' ? Number(value) : fallback;
  const related = relationships.filter((item) => item.childTableId === found.table.id || item.parentTableId === found.table.id);
  const nameOf = (tableId: string) => findTable(document, tableId)?.table.definition.name ?? '?';
  return <aside className="model-inspector" aria-label="Inspector">
    <h2 className="designer-section-title">Table</h2>
    <dl className="model-inspector-facts">
      <dt>Name</dt><dd>{definition.name}</dd>
      <dt>Schema</dt><dd>{found.schema.name}</dd>
      <dt>Columns</dt><dd>{definition.columns.length}</dd>
      {definition.comment && <><dt>Comment</dt><dd>{definition.comment}</dd></>}
    </dl>
    <button type="button" className="secondary-button" onClick={() => onEdit(found.table.id)}><Pencil size={12} /> Edit Table…</button>
    {related.length > 0 && <>
      <h2 className="designer-section-title">Relationships</h2>
      <ul className="model-nav-list">
        {related.map((item) => <li key={item.id}><button type="button" className="model-nav-item" onClick={() => onEdgeAction(item, 'edit')}
          title="Edit relationship">{item.name}: {item.childTableId === found.table.id ? `→ ${nameOf(item.parentTableId)}` : `← ${nameOf(item.childTableId)}`}</button></li>)}
      </ul>
    </>}
    <h2 className="designer-section-title">Placement</h2>
    <div className="model-inspector-grid">
      <label>X<input type="number" value={placement.x} onChange={(event) => set({ x: number(event.target.value, placement.x) }, `x:${placement.id}`)} disabled={placement.locked} /></label>
      <label>Y<input type="number" value={placement.y} onChange={(event) => set({ y: number(event.target.value, placement.y) }, `y:${placement.id}`)} disabled={placement.locked} /></label>
    </div>
    <div className="model-colors" role="radiogroup" aria-label="Header colour">
      <button type="button" role="radio" aria-checked={placement.color === null} aria-label="Default colour" className="model-color default" onClick={() => set({ color: null })} />
      {PLACEMENT_COLORS.map((color) => <button key={color} type="button" role="radio" aria-checked={placement.color === color} aria-label={`Colour ${color}`}
        className="model-color" style={{ background: color }} onClick={() => set({ color })} />)}
    </div>
    <label className="designer-flag"><input type="checkbox" checked={placement.collapsed} onChange={(event) => set({ collapsed: event.target.checked })} /> Collapsed</label>
    <label className="designer-flag"><input type="checkbox" checked={placement.locked} onChange={(event) => set({ locked: event.target.checked })} /> Locked position</label>
    <div className="model-inspector-actions">
      <button type="button" className="secondary-button" onClick={() => onRemove([placement.id])}>Remove from diagram</button>
      <button type="button" className="secondary-button danger-text" onClick={() => onDelete(found.table.id)}><Trash2 size={12} /> Delete table…</button>
    </div>
  </aside>;
}

function RelationshipInspector({ document, diagram, relationship, onAction }: {
  document: ModelDocument; diagram: ModelDiagram; relationship: Relationship; onAction: (relationship: Relationship, action: EdgeAction) => void;
}) {
  const child = findTable(document, relationship.childTableId)?.table.definition;
  const parent = findTable(document, relationship.parentTableId)?.table.definition;
  const column = (table: typeof child, id: string | null) => table?.columns.find((item) => item.id === id)?.name ?? '?';
  const routed = Boolean(diagramRoutes(diagram).get(relationship.id)?.points.length);
  return inspector('Relationship', <>
    <dl className="model-inspector-facts">
      <dt>Name</dt><dd>{relationship.name}</dd>
      <dt>Parent</dt><dd>{parent?.name}</dd>
      <dt>Child</dt><dd>{child?.name}</dd>
      <dt>Columns</dt><dd>{relationship.pairs.map((pair) => `${column(child, pair.childColumnId)} → ${column(parent, pair.parentColumnId)}`).join(', ')}</dd>
      <dt>Kind</dt><dd>{relationship.oneToOne ? 'One-to-one' : 'One-to-many'}, {relationship.identifying ? 'identifying' : 'non-identifying'}{relationship.optional ? ', optional' : ''}</dd>
      <dt>Actions</dt><dd>On delete {relationship.key.onDelete || 'default'} · on update {relationship.key.onUpdate || 'default'}</dd>
      <dt>Route</dt><dd>{routed ? 'Manual' : 'Automatic'}</dd>
    </dl>
    <div className="model-inspector-actions">
      <button type="button" className="secondary-button" onClick={() => onAction(relationship, 'edit')}><Pencil size={12} /> Edit Relationship…</button>
      <button type="button" className="secondary-button" disabled={!routed} onClick={() => onAction(relationship, 'reset-route')}>Reset route</button>
      <button type="button" className="secondary-button danger-text" onClick={() => onAction(relationship, 'delete')}><Trash2 size={12} /> Delete relationship</button>
    </div>
    <p className="field-hint">The foreign key in {child?.name} defines it; its columns stay when it is deleted. Right-click the line to add a bend.</p>
  </>);
}

function NoteInspector({ note, set, onAction }: { note: NotePlacement; set: (patch: NotePatch, group?: string) => void; onAction: (id: string, action: AnnotationAction) => void }) {
  return inspector('Note', <>
    <label className="model-inspector-field">Text<textarea rows={5} value={note.text} disabled={note.locked}
      onChange={(event) => set({ text: event.target.value }, `note-text:${note.id}`)} /></label>
    <div className="model-colors" role="radiogroup" aria-label="Note colour">
      <button type="button" role="radio" aria-checked={note.color === null} aria-label="Default colour" className="model-color default" onClick={() => set({ color: null })} />
      {NOTE_COLORS.map((color) => <button key={color} type="button" role="radio" aria-checked={note.color === color} aria-label={`Colour ${color}`}
        className="model-color" style={{ background: color }} onClick={() => set({ color })} />)}
    </div>
    <label className="model-inspector-field">Font size<select value={note.fontSize} onChange={(event) => set({ fontSize: Number(event.target.value) })}>
      {NOTE_FONT_SIZES.map((size) => <option key={size} value={size}>{size}px</option>)}</select></label>
    <label className="designer-flag"><input type="checkbox" checked={note.locked} onChange={(event) => set({ locked: event.target.checked })} /> Locked</label>
    <button type="button" className="secondary-button danger-text" onClick={() => onAction(note.id, 'delete')}><Trash2 size={12} /> Delete note</button>
    <p className="field-hint">Notes document the diagram; they generate no SQL.</p>
  </>);
}

function LayerInspector({ layer, set, onAction }: { layer: LayerPlacement; set: (patch: LayerPatch, group?: string) => void; onAction: (id: string, action: AnnotationAction) => void }) {
  return inspector('Layer', <>
    <label className="model-inspector-field">Title<input value={layer.title} maxLength={200} onChange={(event) => set({ title: event.target.value }, `layer-title:${layer.id}`)} /></label>
    <div className="model-colors" role="radiogroup" aria-label="Layer colour">
      {LAYER_COLORS.map((color) => <button key={color} type="button" role="radio" aria-checked={layer.color === color} aria-label={`Colour ${color}`}
        className="model-color" style={{ background: color }} onClick={() => set({ color })} />)}
    </div>
    <label className="model-inspector-field">Opacity {Math.round(layer.opacity * 100)}%<input type="range" min={0} max={60} value={Math.round(layer.opacity * 100)}
      onChange={(event) => set({ opacity: Number(event.target.value) / 100 }, `layer-opacity:${layer.id}`)} /></label>
    <label className="model-inspector-field">Border<select value={layer.border} onChange={(event) => set({ border: event.target.value as LayerPlacement['border'] })}>
      <option value="solid">Solid</option><option value="dashed">Dashed</option><option value="none">None</option></select></label>
    <label className="designer-flag"><input type="checkbox" checked={!layer.hidden} onChange={(event) => set({ hidden: !event.target.checked })} /> Visible</label>
    <label className="designer-flag"><input type="checkbox" checked={layer.locked} onChange={(event) => set({ locked: event.target.checked })} /> Locked</label>
    <div className="model-tools" role="group" aria-label="Stacking">
      <button type="button" className="icon-button" aria-label="Bring to front" title="Bring to front" onClick={() => onAction(layer.id, 'front')}><ArrowUpToLine size={14} /></button>
      <button type="button" className="secondary-button" onClick={() => onAction(layer.id, 'forward')}>Forward</button>
      <button type="button" className="secondary-button" onClick={() => onAction(layer.id, 'backward')}>Backward</button>
      <button type="button" className="icon-button" aria-label="Send to back" title="Send to back" onClick={() => onAction(layer.id, 'back')}><ArrowDownToLine size={14} /></button>
    </div>
    <button type="button" className="secondary-button danger-text" onClick={() => onAction(layer.id, 'delete')}><Trash2 size={12} /> Delete layer</button>
    <p className="field-hint">Moving a layer moves what lies on it. Layers group the diagram; they generate no SQL.</p>
  </>);
}

/** The model's properties, schemas and diagrams. */
function ModelOverview({ document, engine, versionLabel, apply }: {
  document: ModelDocument; engine: ModelEngine | undefined; versionLabel: string | undefined; apply: Apply;
}) {
  const counts = modelCounts(document);
  return <div className="designer-scroll console-scroll">
    <section className="model-section" aria-label="Model">
      <h2 className="designer-section-title">Model</h2>
      <div className="model-properties">
        <label>Name<input value={document.model.name} maxLength={200} onChange={(event) => apply(updateInfo(document, { name: event.target.value }), 'info:name')} /></label>
        <label>Author<input value={document.model.author} maxLength={200} onChange={(event) => apply(updateInfo(document, { author: event.target.value }), 'info:author')} /></label>
        <label className="wide">Description<textarea rows={2} value={document.model.description} onChange={(event) => apply(updateInfo(document, { description: event.target.value }), 'info:description')} /></label>
        <div><span className="field-hint">Target</span><strong>{versionLabel ?? `${document.model.engine.plugin} ${document.model.engine.version}`}</strong>
          {!engine && <span className="field-error"> No installed plugin can model this engine.</span>}</div>
        <div><span className="field-hint">Contents</span><strong>{counts.schemas} schemas · {counts.tables} tables · {counts.diagrams} diagrams</strong></div>
      </div>
    </section>
    <NamedList title="Schemas" items={document.schemas.map((schema) => ({ id: schema.id, name: schema.name, detail: `${schema.tables.length} tables`,
      isDefault: schema.name === document.model.defaultSchema }))}
      addLabel="Add schema" onAdd={(name) => apply(addSchema(document, crypto.randomUUID(), name))}
      onRename={(id, name) => apply(renameSchema(document, id, name))} onRemove={(id) => apply(removeSchema(document, id))}
      onDefault={(id) => apply(setDefaultSchema(document, id))} />
    <NamedList title="Diagrams" items={document.diagrams.map((diagram) => ({ id: diagram.id, name: diagram.name, detail: `${tablePlacements(diagram).length} tables placed` }))}
      addLabel="Add diagram" onAdd={(name) => apply(addDiagram(document, crypto.randomUUID(), name))}
      onRename={(id, name) => apply(renameDiagram(document, id, name))} onRemove={(id) => apply(removeDiagram(document, id))} />
  </div>;
}

interface ListItem { id: string; name: string; detail: string; isDefault?: boolean }

/** Objects of one kind with add, rename and remove; names are edited in place, objects keep their ids. */
function NamedList({ title, items, addLabel, onAdd, onRename, onRemove, onDefault }: {
  title: string; items: ListItem[]; addLabel: string; onAdd: (name: string) => boolean; onRename: (id: string, name: string) => boolean;
  onRemove: (id: string) => boolean; onDefault?: (id: string) => boolean;
}) {
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<Record<string, string>>({});
  const commit = (item: ListItem) => {
    const value = editing[item.id];
    if (value !== undefined && value !== item.name && !onRename(item.id, value)) return;
    setEditing(({ [item.id]: _done, ...rest }) => rest);
  };
  return <section className="model-section" aria-label={title}>
    <h2 className="designer-section-title">{title}</h2>
    <ul className="model-list">
      {items.map((item) => <li key={item.id}>
        <input aria-label={`Name of ${item.name}`} value={editing[item.id] ?? item.name} onChange={(event) => setEditing((current) => ({ ...current, [item.id]: event.target.value }))}
          onBlur={() => commit(item)} onKeyDown={(event) => {
            if (event.key === 'Enter') commit(item);
            if (event.key === 'Escape') setEditing(({ [item.id]: _cancelled, ...rest }) => rest);
          }} />
        <span className="field-hint">{item.detail}{item.isDefault ? ' · default' : ''}</span>
        {onDefault && !item.isDefault && <button type="button" className="icon-button" aria-label={`Make ${item.name} the default schema`} title="Make default"
          onClick={() => onDefault(item.id)}><Star size={13} /></button>}
        <button type="button" className="icon-button" aria-label={`Remove ${item.name}`} title="Remove" onClick={() => onRemove(item.id)}><Trash2 size={13} /></button>
      </li>)}
    </ul>
    <form className="model-add" onSubmit={(event: FormEvent) => { event.preventDefault(); if (onAdd(name)) setName(''); }}>
      <input aria-label={addLabel} placeholder={addLabel} value={name} onChange={(event) => setName(event.target.value)} />
      <button type="submit" className="secondary-button"><Plus size={12} /> Add</button>
    </form>
  </section>;
}

function SaveAsDialog({ path, onClose, onSave }: { path: string; onClose: () => void; onSave: (path: string, overwrite: boolean) => Promise<string | null> }) {
  const [target, setTarget] = useState(path);
  const [overwrite, setOverwrite] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <Modal title="Save Model As" description="Type the full path of the new .sqlmodel file." onClose={onClose}>
    <form className="model-form" onSubmit={(event) => { event.preventDefault(); void onSave(target.trim(), overwrite).then(setError); }}>
      <label>File path<input value={target} spellCheck={false} onChange={(event) => setTarget(event.target.value)} /></label>
      <label className="designer-flag"><input type="checkbox" checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)} /> Replace the file if it exists</label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button" disabled={!target.trim()}>Save</button>
      </div>
    </form>
  </Modal>;
}
