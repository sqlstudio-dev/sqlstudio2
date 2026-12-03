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

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ReactFlowProvider, useReactFlow } from '@xyflow/react';
import { Crosshair, Download, Grid3x3, Hand, Maximize2, MousePointer2, Pencil, Plus, Save, Search, SquarePlus as TablePlusIcon, Star, Trash2 } from 'lucide-react';
import type { ModelDiagram, ModelDocument, ModelEngine } from '../../models/modeling';
import { useModeling } from '../../modeling/ModelingContext';
import {
  addDiagram, addSchema, modelCounts, removeDiagram, removeSchema, renameDiagram, renameSchema, setDefaultSchema, updateInfo, type CommandResult,
} from '../../modeling/modelCommands';
import {
  addTable, deleteTable, findTable, movePlacements, PLACEMENT_COLORS, placeTable, removePlacements, tablePlacementCount, tablePlacements, updatePlacement, updateTable,
} from '../../modeling/diagram';
import { isModelDirty, type ModelTab } from '../../modeling/modelingReducer';
import { useOfflineCapabilities } from '../../tableDesigner/hooks';
import { Modal } from '../ui/Modal';
import { DiagramCanvas, TABLE_DRAG_TYPE, type CanvasTool } from './DiagramCanvas';
import { downloadModel } from './ModelingHome';
import { ModelTableDesigner } from './ModelTableDesigner';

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

/**
 * One open model: navigator, diagram canvas and inspector, with the model's properties in Overview. Save (Ctrl/Cmd+S),
 * Save As (Ctrl/Cmd+Shift+S) and Close. Nothing here touches a database.
 */
export function ModelDocumentView(props: { tab: ModelTab; engines: ModelEngine[]; onCloseRequest: () => void }) {
  return <ReactFlowProvider><ModelWorkspace {...props} /></ReactFlowProvider>;
}

function ModelWorkspace({ tab, engines, onCloseRequest }: { tab: ModelTab; engines: ModelEngine[]; onCloseRequest: () => void }) {
  const { actions } = useModeling();
  const flow = useReactFlow();
  const { document } = tab;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [savingAs, setSavingAs] = useState(false);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<'diagram' | 'overview'>('diagram');
  const [tool, setTool] = useState<CanvasTool>('select');
  const [snap, setSnap] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [designing, setDesigning] = useState<Designing | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [layout, setLayout] = useState<ViewLayout>(storedLayout);
  const [diagramId, setDiagramId] = useState<string>(() => {
    try { const stored = localStorage.getItem(activeDiagramKey(document.model.id)); if (document.diagrams.some((item) => item.id === stored)) return stored!; } catch { /* default below */ }
    return document.diagrams[0].id;
  });
  const diagram = document.diagrams.find((item) => item.id === diagramId) ?? document.diagrams[0];
  const dirty = isModelDirty(tab);
  const engine = engines.find((item) => item.id === document.model.engine.plugin);
  const version = engine?.versions.find((item) => item.id === document.model.engine.version);
  const [capabilities] = useOfflineCapabilities(document.model.engine.plugin, document.model.engine.version);
  const types = capabilities.status === 'ready' ? capabilities.capabilities.dataTypes : [];

  useEffect(() => { try { localStorage.setItem(activeDiagramKey(document.model.id), diagram.id); } catch { /* convenience only */ } }, [document.model.id, diagram.id]);
  useEffect(() => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* convenience only */ } }, [layout]);

  const apply = (result: CommandResult) => {
    if ('error' in result) { setError(result.error); return false; }
    setError(null);
    actions.edit(tab.key, result.document);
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
  const defaultSchemaId = document.schemas.find((item) => item.name === document.model.defaultSchema)?.id ?? document.schemas[0].id;

  // Shortcuts while this model is shown: Ctrl/Cmd+S saves, Ctrl/Cmd+Shift+S saves as; V, H and T pick tools and Escape
  // cancels one, except while typing in a field or an editor.
  const shortcuts = useRef({ save, saveAs: () => setSavingAs(true), setTool });
  useEffect(() => { shortcuts.current = { save, saveAs: () => setSavingAs(true), setTool }; });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (event.shiftKey) shortcuts.current.saveAs(); else void shortcuts.current.save();
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (event.ctrlKey || event.metaKey || event.altKey || target?.closest('input, textarea, select, [contenteditable="true"], .cm-editor, [role="dialog"]')) return;
      const tools: Record<string, CanvasTool> = { v: 'select', h: 'pan', t: 'add-table', escape: 'select' };
      const next = tools[event.key.toLowerCase()];
      if (next) shortcuts.current.setTool(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const designerTable = designing?.tableId ? findTable(document, designing.tableId) : null;
  const toolButton = (id: CanvasTool, label: string, shortcut: string, icon: ReactNode) =>
    <button type="button" className={`icon-button${tool === id ? ' pressed' : ''}`} aria-pressed={tool === id} aria-label={label} title={`${label} (${shortcut})`}
      onClick={() => setTool(id)} disabled={view !== 'diagram' || Boolean(designing)}>{icon}</button>;

  return <main className="console-main model-document" aria-label={document.model.name}>
    <header className="console-toolbar"><div className="toolbar-left">
      <div className="connection-label"><strong>{document.model.name}</strong><span>{version?.label ?? document.model.engine.plugin} · offline model</span></div>
      <div className="model-tools" role="group" aria-label="Diagram tools">
        {toolButton('select', 'Select', 'V', <MousePointer2 size={15} />)}
        {toolButton('pan', 'Pan', 'H', <Hand size={15} />)}
        {toolButton('add-table', 'Add Table', 'T', <TablePlus size={15} />)}
        <button type="button" className="icon-button" aria-label="Fit diagram" title="Fit diagram" disabled={view !== 'diagram' || Boolean(designing)}
          onClick={() => void flow.fitView({ padding: 0.2, duration: 200 })}><Maximize2 size={15} /></button>
        <button type="button" className={`icon-button${snap ? ' pressed' : ''}`} aria-pressed={snap} aria-label="Snap to grid" title="Snap to grid"
          onClick={() => setSnap((value) => !value)}><Grid3x3 size={15} /></button>
      </div>
    </div><div className="toolbar-actions">
      <button type="button" className={`secondary-button${view === 'overview' ? ' pressed' : ''}`} aria-pressed={view === 'overview'}
        onClick={() => setView((value) => value === 'overview' ? 'diagram' : 'overview')}>Overview</button>
      <button type="button" className="run-button" disabled={busy} onClick={() => void save()} title="Save (Ctrl+S)"><Save size={13} /> Save</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => setSavingAs(true)} title="Save As (Ctrl+Shift+S)">Save As…</button>
      <button type="button" className="secondary-button" onClick={() => downloadModel(document)} title="Download this model, including unsaved changes"><Download size={13} /> Export</button>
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
      <ModelNavigator document={document} diagram={diagram} onDiagram={(id) => { setDiagramId(id); setSelected([]); }} onLocate={locate}
        onPlace={(tableId) => place(tableId)} onEdit={(tableId) => { const found = findTable(document, tableId); if (found) setDesigning({ schemaId: found.schema.id, tableId, at: null }); }}
        onNewTable={(schemaId) => setDesigning({ schemaId, tableId: null, at: center() })} />
      <PanelResizer label="Navigator width" value={layout.navigator} onChange={(value) => setLayout((current) => ({ ...current, navigator: value }))} />
      <div className="model-center">
        {view === 'overview' ? <ModelOverview document={document} engine={engine} versionLabel={version?.label} apply={apply} />
          : designing ? <ModelTableDesigner key={`${designing.schemaId}:${designing.tableId ?? 'new'}`} model={document} schemaId={designing.schemaId}
            tableId={designing.tableId} definition={designerTable?.table.definition ?? null} onClose={() => setDesigning(null)}
            onApply={(definition) => {
              const applied = designing.tableId ? apply(updateTable(document, designing.tableId, definition))
                : apply(addTable(document, designing.schemaId, crypto.randomUUID(), definition,
                  designing.at ? { diagramId: diagram.id, placementId: crypto.randomUUID(), ...designing.at } : undefined));
              if (applied) { setDesigning(null); setTool('select'); }
            }} />
          : <DiagramCanvas key={diagram.id} document={document} diagram={diagram} types={types} tool={tool} snap={snap} selected={selected} onSelect={setSelected}
            onMove={(moves) => apply(movePlacements(document, diagram.id, moves))}
            onAddTableAt={(x, y) => setDesigning({ schemaId: defaultSchemaId, tableId: null, at: { x, y } })}
            onPlaceTable={(tableId, x, y) => place(tableId, { x, y })}
            onEditTable={(tableId) => { const found = findTable(document, tableId); if (found) setDesigning({ schemaId: found.schema.id, tableId, at: null }); }}
            onPlacementAction={(placement, action) => {
              if (action === 'collapse') apply(updatePlacement(document, diagram.id, placement.id, { collapsed: !placement.collapsed }));
              else if (action === 'lock') apply(updatePlacement(document, diagram.id, placement.id, { locked: !placement.locked }));
              else if (action === 'remove') { apply(removePlacements(document, diagram.id, [placement.id])); setSelected([]); }
              else setDeleting(placement.objectId);
            }}
            onRemovePlacements={(ids) => { apply(removePlacements(document, diagram.id, ids)); setSelected([]); }} />}
      </div>
      <PanelResizer label="Inspector width" value={layout.inspector} invert onChange={(value) => setLayout((current) => ({ ...current, inspector: value }))} />
      <ModelInspector document={document} diagram={diagram} selected={selected} apply={apply}
        onEdit={(tableId) => { const found = findTable(document, tableId); if (found) setDesigning({ schemaId: found.schema.id, tableId, at: null }); }}
        onRemove={(ids) => { apply(removePlacements(document, diagram.id, ids)); setSelected([]); }} onDelete={setDeleting} />
    </div>
    <footer className="console-statusbar"><span>{dirty ? 'Unsaved changes' : 'Saved'}</span>
      <span>{diagram.name} · {tablePlacements(diagram).length} tables placed · {tab.path} · revision {tab.saved.model.revision}</span></footer>
    {deleting && (() => {
      const found = findTable(document, deleting);
      const count = tablePlacementCount(document, deleting);
      return found && <Modal title={`Delete table ${found.table.definition.name}?`} onClose={() => setDeleting(null)}
        description={`The table is deleted from the model${count ? ` and removed from ${count} diagram${count === 1 ? '' : 's'}` : ''}. Save the model to keep the change.`}>
        <div className="dialog-actions">
          <button type="button" className="secondary-button" onClick={() => setDeleting(null)}>Cancel</button>
          <button type="button" className="run-button danger-button" onClick={() => { apply(deleteTable(document, deleting)); setDeleting(null); setSelected([]); }}>Delete table</button>
        </div>
      </Modal>;
    })()}
    {savingAs && <SaveAsDialog path={tab.path} onClose={() => setSavingAs(false)} onSave={async (path, overwrite) => {
      const failure = await actions.saveAs(tab.key, path, overwrite);
      if (!failure) { setSavingAs(false); setNotice(`Saved as ${path}.`); setError(null); }
      return failure;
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

/** Diagrams and the model's tables; tables show whether this diagram places them, and can be dragged onto the canvas. */
function ModelNavigator({ document, diagram, onDiagram, onLocate, onPlace, onEdit, onNewTable }: {
  document: ModelDocument; diagram: ModelDiagram; onDiagram: (id: string) => void; onLocate: (tableId: string) => void; onPlace: (tableId: string) => void;
  onEdit: (tableId: string) => void; onNewTable: (schemaId: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const placed = new Set(tablePlacements(diagram).map((placement) => placement.objectId));
  const text = filter.trim().toLowerCase();
  return <aside className="model-navigator" aria-label="Model navigator">
    <h2 className="designer-section-title">Diagrams</h2>
    <ul className="model-nav-list">
      {document.diagrams.map((item) => <li key={item.id}><button type="button" className={`model-nav-item${item.id === diagram.id ? ' active' : ''}`}
        aria-current={item.id === diagram.id ? 'true' : undefined} onClick={() => onDiagram(item.id)}>{item.name}</button></li>)}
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
  </aside>;
}

/** Properties of what is selected on the diagram: the table and its placement, or the diagram itself. */
function ModelInspector({ document, diagram, selected, apply, onEdit, onRemove, onDelete }: {
  document: ModelDocument; diagram: ModelDiagram; selected: string[]; apply: (result: CommandResult) => boolean;
  onEdit: (tableId: string) => void; onRemove: (ids: string[]) => void; onDelete: (tableId: string) => void;
}) {
  const placements = tablePlacements(diagram).filter((placement) => selected.includes(placement.id));
  if (placements.length > 1) {
    return <aside className="model-inspector" aria-label="Inspector"><h2 className="designer-section-title">{placements.length} tables selected</h2>
      <button type="button" className="secondary-button" onClick={() => onRemove(placements.map((placement) => placement.id))}>Remove from diagram</button></aside>;
  }
  const placement = placements[0];
  const found = placement ? findTable(document, placement.objectId) : null;
  if (!placement || !found) {
    return <aside className="model-inspector" aria-label="Inspector"><h2 className="designer-section-title">Diagram</h2>
      <p className="field-hint">{diagram.name}: {tablePlacements(diagram).length} tables placed.</p>
      <p className="field-hint">Select a table to see its properties. Double-click a table, or use Add Table, to design one.</p></aside>;
  }
  const { definition } = found.table;
  const set = (patch: Parameters<typeof updatePlacement>[3]) => apply(updatePlacement(document, diagram.id, placement.id, patch));
  const number = (value: string, fallback: number) => Number.isFinite(Number(value)) && value.trim() !== '' ? Number(value) : fallback;
  return <aside className="model-inspector" aria-label="Inspector">
    <h2 className="designer-section-title">Table</h2>
    <dl className="model-inspector-facts">
      <dt>Name</dt><dd>{definition.name}</dd>
      <dt>Schema</dt><dd>{found.schema.name}</dd>
      <dt>Columns</dt><dd>{definition.columns.length}</dd>
      {definition.comment && <><dt>Comment</dt><dd>{definition.comment}</dd></>}
    </dl>
    <button type="button" className="secondary-button" onClick={() => onEdit(found.table.id)}><Pencil size={12} /> Edit Table…</button>
    <h2 className="designer-section-title">Placement</h2>
    <div className="model-inspector-grid">
      <label>X<input type="number" value={placement.x} onChange={(event) => set({ x: number(event.target.value, placement.x) })} disabled={placement.locked} /></label>
      <label>Y<input type="number" value={placement.y} onChange={(event) => set({ y: number(event.target.value, placement.y) })} disabled={placement.locked} /></label>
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

/** The model's properties, schemas and diagrams. */
function ModelOverview({ document, engine, versionLabel, apply }: {
  document: ModelDocument; engine: ModelEngine | undefined; versionLabel: string | undefined; apply: (result: CommandResult) => boolean;
}) {
  const counts = modelCounts(document);
  return <div className="designer-scroll console-scroll">
    <section className="model-section" aria-label="Model">
      <h2 className="designer-section-title">Model</h2>
      <div className="model-properties">
        <label>Name<input value={document.model.name} maxLength={200} onChange={(event) => apply(updateInfo(document, { name: event.target.value }))} /></label>
        <label>Author<input value={document.model.author} maxLength={200} onChange={(event) => apply(updateInfo(document, { author: event.target.value }))} /></label>
        <label className="wide">Description<textarea rows={2} value={document.model.description} onChange={(event) => apply(updateInfo(document, { description: event.target.value }))} /></label>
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
