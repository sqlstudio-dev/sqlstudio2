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

import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent } from 'react';
import {
  applyNodeChanges, Background, BackgroundVariant, ConnectionMode, Controls, MiniMap, ReactFlow, useReactFlow, type Connection, type EdgeChange,
  type NodeChange, type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { ModelDiagram, ModelDocument } from '../../models/modeling';
import type { DataTypeDescriptor } from '../../models/tableDesigner';
import { layerContents, layerPlacements, notePlacements, type Box, type StackMove } from '../../modeling/annotations';
import { findTable, tablePlacements, type TablePlacement } from '../../modeling/diagram';
import { diagramRoutes, modelRelationships, type Relationship } from '../../modeling/relationships';
import { bendInsertIndex, type Point } from '../../modeling/routing';
import { formatType } from '../../tableDesigner/design';
import { ContextMenu, type ContextMenuItem } from '../ui/ContextMenu';
import { LayerNode, NoteNode, type LayerFlowNode, type NoteFlowNode } from './AnnotationNodes';
import { CanvasContext, type CanvasCallbacks } from './canvasContext';
import { RelationshipEdge, type RelationshipFlowEdge } from './RelationshipEdge';
import { TableNode, type TableFlowNode } from './TableNode';

export type CanvasTool = 'select' | 'pan' | 'add-table' | 'add-note' | 'add-layer' | 'relate';
/** The drag-and-drop type of a model table dragged from the navigator. */
export const TABLE_DRAG_TYPE = 'application/x-endless-model-table';
const nodeTypes = { table: TableNode, note: NoteNode, layer: LayerNode };
const edgeTypes = { relationship: RelationshipEdge };
type DiagramFlowNode = TableFlowNode | NoteFlowNode | LayerFlowNode;
type TableAction = 'edit' | 'collapse' | 'lock' | 'remove' | 'delete';
export type AnnotationAction = 'lock' | 'hide' | 'delete' | StackMove;
export type EdgeAction = 'edit' | 'reset-route' | 'delete';
type EdgeMenuAction = EdgeAction | 'add-bend';
/** Layers stay below everything, even when selected (selection raises nodes by 1000). */
const LAYER_Z = -2000;

const viewportKey = (modelId: string, diagramId: string) => `endless.modeling.viewport:${modelId}:${diagramId}`;
function storedViewport(modelId: string, diagramId: string): Viewport | null {
  try {
    const value = JSON.parse(localStorage.getItem(viewportKey(modelId, diagramId)) ?? 'null') as Viewport | null;
    return value && [value.x, value.y, value.zoom].every((number) => typeof number === 'number' && Number.isFinite(number)) && value.zoom > 0 ? value : null;
  } catch { return null; }
}

/** Flow nodes of the diagram's tables: positions and colours from placements, rows from table definitions. */
export function diagramNodes(document: ModelDocument, diagram: ModelDiagram, types: readonly DataTypeDescriptor[]): TableFlowNode[] {
  return tablePlacements(diagram).flatMap((placement): TableFlowNode[] => {
    const found = findTable(document, placement.objectId);
    if (!found) return [];
    const { definition } = found.table;
    const unique = new Set(definition.indexes.filter((index) => index.unique && index.columns.length === 1).map((index) => index.columns[0].columnId));
    return [{
      id: placement.id, type: 'table', position: { x: placement.x, y: placement.y }, draggable: !placement.locked,
      ...(placement.width ? { width: placement.width } : {}),
      data: { tableId: found.table.id, name: definition.name, schema: found.schema.name, color: placement.color, collapsed: placement.collapsed,
        locked: placement.locked,
        rows: definition.columns.map((column) => {
          const type = types.find((item) => item.id === column.typeId);
          return { id: column.id, name: column.name, type: type ? formatType(type, column.params) : column.computed ? 'computed' : column.typeId ?? '',
            primaryKey: column.primaryKey, notNull: column.notNull, unique: column.unique || unique.has(column.id), generated: Boolean(column.computed) };
        }) },
    }];
  });
}

/** Flow nodes of the diagram's layers (stacked below everything) and notes. */
export function annotationNodes(diagram: ModelDiagram): (LayerFlowNode | NoteFlowNode)[] {
  return [
    ...layerPlacements(diagram).map((layer, index): LayerFlowNode => ({ id: layer.id, type: 'layer', position: { x: layer.x, y: layer.y }, width: layer.width, height: layer.height,
      zIndex: LAYER_Z + index, draggable: !layer.locked, hidden: layer.hidden, data: { layer } })),
    ...notePlacements(diagram).map((note): NoteFlowNode => ({ id: note.id, type: 'note', position: { x: note.x, y: note.y }, width: note.width, height: note.height,
      draggable: !note.locked, data: { note } })),
  ];
}

const relationshipLabel = (relationship: Relationship) => `${relationship.name} · ${relationship.oneToOne ? '1:1' : '1:N'}`;

/** Relationship edges between the tables placed on the diagram, from parent key rows to child foreign key rows. */
export function diagramEdges(document: ModelDocument, diagram: ModelDiagram, selected: readonly string[]): RelationshipFlowEdge[] {
  const placements = new Map(tablePlacements(diagram).map((placement) => [placement.objectId, placement]));
  const routes = diagramRoutes(diagram);
  const chosen = new Set(selected);
  const lanes = new Map<string, number>();
  return modelRelationships(document).flatMap((relationship): RelationshipFlowEdge[] => {
    const parent = placements.get(relationship.parentTableId);
    const child = placements.get(relationship.childTableId);
    if (!parent || !child) return [];
    const pair = [parent.id, child.id].sort().join('|');
    const lane = lanes.get(pair) ?? 0;
    lanes.set(pair, lane + 1);
    const first = relationship.pairs[0];
    const parentColumnId = parent.collapsed ? null : first?.parentColumnId ?? null;
    const childColumnId = child.collapsed ? null : first?.childColumnId ?? null;
    const childName = findTable(document, relationship.childTableId)?.table.definition.name ?? '';
    const parentName = findTable(document, relationship.parentTableId)?.table.definition.name ?? '';
    return [{
      id: relationship.id, type: 'relationship', source: parent.id, target: child.id,
      sourceHandle: `${parentColumnId ?? 'table'}:r`, targetHandle: `${childColumnId ?? 'table'}:l`,
      selected: chosen.has(relationship.id),
      ariaLabel: `Relationship ${relationship.name}: ${childName} references ${parentName}`,
      data: { relationship, parentColumnId, childColumnId, lane, label: relationshipLabel(relationship),
        highlighted: chosen.has(parent.id) || chosen.has(child.id), bends: routes.get(relationship.id)?.points ?? [] },
    }];
  });
}

/** Boxes of the canvas's nodes, sized as drawn (tables by measurement, notes and layers by their placement). */
function nodeBoxes(nodes: readonly DiagramFlowNode[]): Map<string, Box & { kind: string }> {
  return new Map(nodes.map((node) => [node.id, { kind: node.type, x: node.position.x, y: node.position.y,
    width: node.measured?.width ?? node.width ?? 240, height: node.measured?.height ?? node.height ?? 120 }]));
}

/** What hidden layers contain is hidden with them. */
function hideLayerContents(nodes: DiagramFlowNode[]): DiagramFlowNode[] {
  const hidden = nodes.filter((node): node is LayerFlowNode => node.type === 'layer' && node.data.layer.hidden);
  if (!hidden.length) return nodes;
  const boxes = nodeBoxes(nodes);
  const covered = new Set(hidden.flatMap((node) => layerContents({ id: node.id, ...boxes.get(node.id)! }, boxes)));
  return nodes.map((node) => covered.has(node.id) ? { ...node, hidden: true } : node);
}

/** What a node's handles depend on: a table's shown rows. */
const rowSignature = (node: DiagramFlowNode) => node.type === 'table' ? `${node.data.collapsed}|${node.data.rows.map((row) => row.id).join(',')}` : '';

/** The column a handle belongs to (`<columnId>:l` / `:r`), or null for a table's header handle. */
const handleColumn = (handle: string | null | undefined) => !handle || handle.startsWith('table:') ? null : handle.slice(0, -2);

export interface RelationshipEnd { placementId: string; columnId: string | null }
type Menu = { kind: 'table'; placement: TablePlacement; x: number; y: number }
  | { kind: 'annotation'; id: string; layer: boolean; locked: boolean; hidden: boolean; x: number; y: number }
  | { kind: 'edge'; relationship: Relationship; x: number; y: number; at: Point };

interface DiagramCanvasProps {
  document: ModelDocument;
  diagram: ModelDiagram;
  types: readonly DataTypeDescriptor[];
  tool: CanvasTool;
  snap: boolean;
  showLabels: boolean;
  /** Selected placement ids and relationship (foreign key) ids. */
  selected: string[];
  /** A hint over the canvas, such as the next step of creating a relationship. */
  hint: string | null;
  onSelect: (ids: string[]) => void;
  onMove: (moves: { id: string; x: number; y: number }[]) => void;
  /** A click on empty canvas with a placing tool (table, note, layer). */
  onPlaceAt: (tool: CanvasTool, x: number, y: number) => void;
  onPlaceTable: (tableId: string, x: number, y: number) => void;
  onEditTable: (tableId: string) => void;
  onTableAction: (placement: TablePlacement, action: 'collapse' | 'lock' | 'remove' | 'delete') => void;
  onAnnotationAction: (id: string, action: AnnotationAction) => void;
  onEdgeAction: (relationship: Relationship, action: EdgeAction) => void;
  /** Delete pressed: placements leave the diagram (notes and layers are deleted), relationships are deleted from the model. */
  onDelete: (placementIds: string[], relationshipIds: string[]) => void;
  /** Relationship tool: a table was clicked. */
  onRelatePick: (placementId: string) => void;
  /** A connection was dragged from a parent's row (or header) to a child's. */
  onConnect: (parent: RelationshipEnd, child: RelationshipEnd) => void;
  onRoute: (keyId: string, points: Point[]) => void;
  onResize: (id: string, box: Box) => void;
  onNoteText: (id: string, text: string) => void;
}

/**
 * One diagram of a model on a React Flow canvas. The model is the only source of truth: nodes and edges are derived from
 * it, the canvas keeps only transient drag, resize and selection state, and each finished gesture becomes one model edit.
 */
export function DiagramCanvas(props: DiagramCanvasProps) {
  const { document, diagram, types, tool, snap, showLabels, selected, hint, onSelect, onMove } = props;
  const flow = useReactFlow();
  const derived = useMemo<DiagramFlowNode[]>(() => [...annotationNodes(diagram), ...diagramNodes(document, diagram, types)], [document, diagram, types]);
  const [nodes, setNodes] = useState<DiagramFlowNode[]>(derived);
  // The model the nodes were last synced from: edges follow it, so they never name a row the canvas has not drawn yet.
  const [synced, setSynced] = useState({ document, diagram });
  const edges = useMemo(() => diagramEdges(synced.document, synced.diagram, selected), [synced, selected]);
  const [menu, setMenu] = useState<Menu | null>(null);
  const placements = useMemo(() => new Map(tablePlacements(diagram).map((placement) => [placement.id, placement])), [diagram]);
  const relationships = useMemo(() => new Map(edges.map((edge) => [edge.id, edge.data!.relationship])), [edges]);
  const initialViewport = useMemo(() => storedViewport(document.model.id, diagram.id), [document.model.id, diagram.id]);
  // Contents carried along by the layers being dragged: id → position when the drag started.
  const carried = useRef<{ layers: Map<string, Point>; contents: Map<string, { layer: string; from: Point }> } | null>(null);

  // The model changed (an edit, undo, another panel): take its positions, keep the canvas's selection and the sizes React
  // Flow measured, so relationship anchors stay attached without remeasuring every node. A table whose rows changed is
  // measured again: its row handles moved, and relationships wait for them instead of attaching to stale ones.
  useEffect(() => {
    const chosen = new Set(selected);
    setSynced((current) => current.document === document && current.diagram === diagram ? current : { document, diagram });
    setNodes((current) => {
      const measured = new Map(current.map((node) => [node.id, { measured: node.measured, rows: rowSignature(node) }]));
      return hideLayerContents(derived.map((node) => {
        const previous = measured.get(node.id);
        const keep = previous?.measured && previous.rows === rowSignature(node);
        return { ...node, selected: chosen.has(node.id), ...(keep ? { measured: previous.measured } : {}) } as DiagramFlowNode;
      }));
    });
  }, [derived, selected, document, diagram]);

  const callbacks = useRef(props);
  useEffect(() => { callbacks.current = props; });
  const canvas = useMemo<CanvasCallbacks>(() => ({
    onRoute: (keyId, points) => callbacks.current.onRoute(keyId, points),
    onResize: (id, box) => callbacks.current.onResize(id, box),
    onNoteText: (id, text) => callbacks.current.onNoteText(id, text),
    toFlow: (point) => flow.screenToFlowPosition(point),
    showLabels,
  }), [flow, showLabels]);

  const select = (changes: { id: string; selected: boolean }[]) => {
    if (!changes.length) return;
    const chosen = new Set(selected);
    for (const change of changes) { if (change.selected) chosen.add(change.id); else chosen.delete(change.id); }
    onSelect([...chosen]);
  };
  const onNodesChange = (changes: NodeChange<DiagramFlowNode>[]) => {
    setNodes((current) => applyNodeChanges(changes, current));
    select(changes.flatMap((change) => change.type === 'select' ? [change] : []));
  };
  const onEdgesChange = (changes: EdgeChange<RelationshipFlowEdge>[]) => select(changes.flatMap((change) => change.type === 'select' ? [change] : []));

  const flowPosition = (event: { clientX: number; clientY: number }) => flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const tableId = event.dataTransfer.getData(TABLE_DRAG_TYPE);
    if (!tableId) return;
    event.preventDefault();
    const { x, y } = flowPosition(event);
    props.onPlaceTable(tableId, x, y);
  };

  // Dragging a layer carries what lies on it (unless that is being dragged anyway, or locked).
  const onNodeDragStart = (_event: unknown, _node: DiagramFlowNode, dragged: DiagramFlowNode[]) => {
    const layers = dragged.filter((node) => node.type === 'layer');
    if (!layers.length) { carried.current = null; return; }
    const draggedIds = new Set(dragged.map((node) => node.id));
    const boxes = nodeBoxes(nodes);
    const contents = new Map<string, { layer: string; from: Point }>();
    for (const layer of layers) {
      for (const id of layerContents({ id: layer.id, ...boxes.get(layer.id)! }, boxes)) {
        const node = nodes.find((item) => item.id === id);
        if (!draggedIds.has(id) && !contents.has(id) && node?.draggable !== false) contents.set(id, { layer: layer.id, from: node!.position });
      }
    }
    carried.current = { layers: new Map(layers.map((layer) => [layer.id, layer.position])), contents };
  };
  const onNodeDrag = (_event: unknown, _node: DiagramFlowNode, dragged: DiagramFlowNode[]) => {
    const carry = carried.current;
    if (!carry?.contents.size) return;
    const deltas = new Map(dragged.filter((node) => carry.layers.has(node.id)).map((node) => {
      const from = carry.layers.get(node.id)!;
      return [node.id, { x: node.position.x - from.x, y: node.position.y - from.y }];
    }));
    setNodes((current) => current.map((node) => {
      const content = carry.contents.get(node.id);
      const delta = content && deltas.get(content.layer);
      return delta ? { ...node, position: { x: content.from.x + delta.x, y: content.from.y + delta.y } } : node;
    }));
  };
  const onNodeDragStop = (_event: unknown, _node: DiagramFlowNode, dragged: DiagramFlowNode[]) => {
    const moves = dragged.map((node) => ({ id: node.id, x: node.position.x, y: node.position.y }));
    const carry = carried.current;
    carried.current = null;
    if (carry) {
      const final = new Map(dragged.map((node) => [node.id, node.position]));
      for (const [id, { layer, from }] of carry.contents) {
        const start = carry.layers.get(layer)!;
        const end = final.get(layer) ?? start;
        moves.push({ id, x: from.x + end.x - start.x, y: from.y + end.y - start.y });
      }
    }
    onMove(moves);
  };

  const onConnect = (connection: Connection) => {
    if (connection.source === connection.target && connection.sourceHandle === connection.targetHandle) return;
    props.onConnect({ placementId: connection.source, columnId: handleColumn(connection.sourceHandle) },
      { placementId: connection.target, columnId: handleColumn(connection.targetHandle) });
  };

  /** Adds a bend where the context menu was opened, between the bends (or table ends) of the nearest stretch. */
  const addBend = (keyId: string, at: Point) => {
    const edge = edges.find((item) => item.id === keyId);
    if (!edge?.data) return;
    const boxes = nodeBoxes(nodes);
    const centre = (id: string) => { const box = boxes.get(id); return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : at; };
    const bends = [...edge.data.bends];
    bends.splice(bendInsertIndex(centre(edge.source), centre(edge.target), bends, at), 0, { x: Math.round(at.x), y: Math.round(at.y) });
    props.onRoute(keyId, bends);
  };

  const openMenu = (event: ReactMouseEvent, node: DiagramFlowNode) => {
    event.preventDefault();
    if (node.type === 'table') {
      const placement = placements.get(node.id);
      if (placement) setMenu({ kind: 'table', placement, x: event.clientX, y: event.clientY });
    } else if (node.type === 'layer') {
      setMenu({ kind: 'annotation', id: node.id, layer: true, locked: node.data.layer.locked, hidden: node.data.layer.hidden, x: event.clientX, y: event.clientY });
    } else {
      setMenu({ kind: 'annotation', id: node.id, layer: false, locked: node.data.note.locked, hidden: false, x: event.clientX, y: event.clientY });
    }
  };

  const placing = tool === 'add-table' || tool === 'add-note' || tool === 'add-layer';
  return <CanvasContext.Provider value={canvas}>
    <div className={`diagram-canvas tool-${tool}`} onDrop={onDrop}
      onDragOver={(event) => { if (event.dataTransfer.types.includes(TABLE_DRAG_TYPE)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}>
      <ReactFlow<DiagramFlowNode, RelationshipFlowEdge>
        nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
        nodesDraggable={tool !== 'relate'} connectionMode={ConnectionMode.Loose} onConnect={onConnect}
        onNodeDragStart={onNodeDragStart} onNodeDrag={onNodeDrag} onNodeDragStop={onNodeDragStop}
        onNodeClick={(_event, node) => { if (tool === 'relate' && node.type === 'table') props.onRelatePick(node.id); }}
        onNodeDoubleClick={(_event, node) => { if (node.type === 'table') props.onEditTable(node.data.tableId); }}
        onNodeContextMenu={openMenu}
        onEdgeDoubleClick={(_event, edge) => { if (edge.data) props.onEdgeAction(edge.data.relationship, 'edit'); }}
        onEdgeContextMenu={(event, edge) => {
          event.preventDefault();
          const relationship = relationships.get(edge.id);
          if (relationship) setMenu({ kind: 'edge', relationship, x: event.clientX, y: event.clientY, at: flowPosition(event) });
        }}
        onPaneClick={(event) => { if (placing) { const { x, y } = flowPosition(event); props.onPlaceAt(tool, x, y); } }}
        onDelete={({ nodes: deletedNodes, edges: deletedEdges }) => props.onDelete(deletedNodes.map((node) => node.id), deletedEdges.map((edge) => edge.id))}
        deleteKeyCode={['Delete', 'Backspace']} zoomOnDoubleClick={false}
        panOnDrag={tool === 'pan' ? true : [1, 2]} selectionOnDrag={tool === 'select'} panOnScroll={false} zoomOnScroll
        snapToGrid={snap} snapGrid={[16, 16]} minZoom={0.1} maxZoom={3}
        {...(initialViewport ? { defaultViewport: initialViewport } : { fitView: true })}
        onMoveEnd={(_event, viewport) => { try { localStorage.setItem(viewportKey(document.model.id, diagram.id), JSON.stringify(viewport)); } catch { /* convenience only */ } }}
        proOptions={{ hideAttribution: true }} aria-label={`Diagram ${diagram.name}`}>
        <Background variant={BackgroundVariant.Dots} gap={16} size={1} className="diagram-background" />
        <MiniMap pannable zoomable className="diagram-minimap" ariaLabel="Diagram overview" />
        <Controls className="diagram-controls" showInteractive={false} />
      </ReactFlow>
      {hint && <div className="diagram-hint" role="status">{hint}</div>}
      {menu?.kind === 'table' && <ContextMenu label={`${findTable(document, menu.placement.objectId)?.table.definition.name ?? 'Table'} actions`} x={menu.x} y={menu.y}
        items={[
          { id: 'edit', label: 'Edit Table…' },
          { id: 'collapse', label: menu.placement.collapsed ? 'Expand' : 'Collapse', separatorBefore: true },
          { id: 'lock', label: menu.placement.locked ? 'Unlock Position' : 'Lock Position' },
          { id: 'remove', label: 'Remove from Diagram', separatorBefore: true },
          { id: 'delete', label: 'Delete Table from Model…' },
        ] satisfies ContextMenuItem<TableAction>[]}
        onChoose={(action: TableAction) => {
          const { placement } = menu;
          setMenu(null);
          if (action === 'edit') props.onEditTable(placement.objectId); else props.onTableAction(placement, action);
        }}
        onClose={() => setMenu(null)} />}
      {menu?.kind === 'annotation' && <ContextMenu label={menu.layer ? 'Layer actions' : 'Note actions'} x={menu.x} y={menu.y}
        items={[
          ...(menu.layer ? [
            { id: 'front', label: 'Bring to Front' }, { id: 'forward', label: 'Bring Forward' },
            { id: 'backward', label: 'Send Backward' }, { id: 'back', label: 'Send to Back' },
            { id: 'hide', label: menu.hidden ? 'Show' : 'Hide', separatorBefore: true },
          ] satisfies ContextMenuItem<AnnotationAction>[] : []),
          { id: 'lock', label: menu.locked ? 'Unlock' : 'Lock', separatorBefore: menu.layer },
          { id: 'delete', label: menu.layer ? 'Delete Layer' : 'Delete Note', separatorBefore: true },
        ] satisfies ContextMenuItem<AnnotationAction>[]}
        onChoose={(action: AnnotationAction) => { const { id } = menu; setMenu(null); props.onAnnotationAction(id, action); }}
        onClose={() => setMenu(null)} />}
      {menu?.kind === 'edge' && <ContextMenu label={`${menu.relationship.name} actions`} x={menu.x} y={menu.y}
        items={[
          { id: 'edit', label: 'Edit Relationship…' },
          { id: 'add-bend', label: 'Add Bend Here', separatorBefore: true },
          { id: 'reset-route', label: 'Reset Route', disabled: edges.find((edge) => edge.id === menu.relationship.id)?.data?.bends.length ? undefined : 'Routed automatically' },
          { id: 'delete', label: 'Delete Relationship', separatorBefore: true },
        ] satisfies ContextMenuItem<EdgeMenuAction>[]}
        onChoose={(action: EdgeMenuAction) => {
          const { relationship, at } = menu;
          setMenu(null);
          if (action === 'add-bend') addBend(relationship.id, at); else props.onEdgeAction(relationship, action);
        }}
        onClose={() => setMenu(null)} />}
    </div>
  </CanvasContext.Provider>;
}
