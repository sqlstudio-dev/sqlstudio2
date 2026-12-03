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

import { useEffect, useMemo, useState, type DragEvent, type MouseEvent as ReactMouseEvent } from 'react';
import {
  applyNodeChanges, Background, BackgroundVariant, Controls, MiniMap, ReactFlow, useReactFlow, type NodeChange, type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { ModelDiagram, ModelDocument } from '../../models/modeling';
import type { DataTypeDescriptor } from '../../models/tableDesigner';
import { findTable, tablePlacements, type TablePlacement } from '../../modeling/diagram';
import { formatType } from '../../tableDesigner/design';
import { ContextMenu } from '../ui/ContextMenu';
import { TableNode, type TableFlowNode } from './TableNode';

export type CanvasTool = 'select' | 'pan' | 'add-table';
/** The drag-and-drop type of a model table dragged from the navigator. */
export const TABLE_DRAG_TYPE = 'application/x-endless-model-table';
const nodeTypes = { table: TableNode };
type PlacementAction = 'edit' | 'collapse' | 'lock' | 'remove' | 'delete';

const viewportKey = (modelId: string, diagramId: string) => `endless.modeling.viewport:${modelId}:${diagramId}`;
function storedViewport(modelId: string, diagramId: string): Viewport | null {
  try {
    const value = JSON.parse(localStorage.getItem(viewportKey(modelId, diagramId)) ?? 'null') as Viewport | null;
    return value && [value.x, value.y, value.zoom].every((number) => typeof number === 'number' && Number.isFinite(number)) && value.zoom > 0 ? value : null;
  } catch { return null; }
}

/** Flow nodes derived from the model: positions and colours from placements, rows from table definitions. */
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

interface DiagramCanvasProps {
  document: ModelDocument;
  diagram: ModelDiagram;
  types: readonly DataTypeDescriptor[];
  tool: CanvasTool;
  snap: boolean;
  selected: string[];
  onSelect: (placementIds: string[]) => void;
  onMove: (moves: { id: string; x: number; y: number }[]) => void;
  /** Add Table: a position on the canvas where the new table should go; nothing exists until the designer applies. */
  onAddTableAt: (x: number, y: number) => void;
  onPlaceTable: (tableId: string, x: number, y: number) => void;
  onEditTable: (tableId: string) => void;
  onPlacementAction: (placement: TablePlacement, action: 'collapse' | 'lock' | 'remove' | 'delete') => void;
  onRemovePlacements: (placementIds: string[]) => void;
}

/**
 * One diagram of a model on a React Flow canvas. The model is the only source of truth: nodes are derived from it, the
 * canvas keeps only transient drag and selection state, and each finished drag becomes one model edit.
 */
export function DiagramCanvas({ document, diagram, types, tool, snap, selected, onSelect, onMove, onAddTableAt, onPlaceTable, onEditTable,
  onPlacementAction, onRemovePlacements }: DiagramCanvasProps) {
  const flow = useReactFlow();
  const derived = useMemo(() => diagramNodes(document, diagram, types), [document, diagram, types]);
  const [nodes, setNodes] = useState<TableFlowNode[]>(derived);
  const [menu, setMenu] = useState<{ placement: TablePlacement; x: number; y: number } | null>(null);
  const placements = useMemo(() => new Map(tablePlacements(diagram).map((placement) => [placement.id, placement])), [diagram]);
  const initialViewport = useMemo(() => storedViewport(document.model.id, diagram.id), [document.model.id, diagram.id]);

  // The model changed (an edit, undo, another panel): take its positions, keep the canvas's selection.
  useEffect(() => {
    const chosen = new Set(selected);
    setNodes(derived.map((node) => ({ ...node, selected: chosen.has(node.id) })));
  }, [derived, selected]);

  const onNodesChange = (changes: NodeChange<TableFlowNode>[]) => {
    setNodes((current) => applyNodeChanges(changes, current));
    const selection = changes.filter((change) => change.type === 'select');
    if (selection.length) {
      const chosen = new Set(selected);
      for (const change of selection) if (change.type === 'select') { if (change.selected) chosen.add(change.id); else chosen.delete(change.id); }
      onSelect([...chosen]);
    }
  };

  const flowPosition = (event: { clientX: number; clientY: number }) => flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const tableId = event.dataTransfer.getData(TABLE_DRAG_TYPE);
    if (!tableId) return;
    event.preventDefault();
    const { x, y } = flowPosition(event);
    onPlaceTable(tableId, x, y);
  };

  return <div className={`diagram-canvas tool-${tool}`} onDrop={onDrop}
    onDragOver={(event) => { if (event.dataTransfer.types.includes(TABLE_DRAG_TYPE)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}>
    <ReactFlow<TableFlowNode>
      nodes={nodes} edges={[]} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
      onNodeDragStop={(_event, _node, dragged) => onMove(dragged.map((node) => ({ id: node.id, x: node.position.x, y: node.position.y })))}
      onNodeDoubleClick={(_event, node) => onEditTable(node.data.tableId)}
      onNodeContextMenu={(event: ReactMouseEvent, node) => {
        event.preventDefault();
        const placement = placements.get(node.id);
        if (placement) setMenu({ placement, x: event.clientX, y: event.clientY });
      }}
      onPaneClick={(event) => { if (tool === 'add-table') { const { x, y } = flowPosition(event); onAddTableAt(x, y); } }}
      onNodesDelete={(deleted) => onRemovePlacements(deleted.map((node) => node.id))}
      deleteKeyCode={['Delete', 'Backspace']}
      panOnDrag={tool === 'pan' ? true : [1, 2]} selectionOnDrag={tool === 'select'} panOnScroll={false} zoomOnScroll
      snapToGrid={snap} snapGrid={[16, 16]} minZoom={0.1} maxZoom={3}
      {...(initialViewport ? { defaultViewport: initialViewport } : { fitView: true })}
      onMoveEnd={(_event, viewport) => { try { localStorage.setItem(viewportKey(document.model.id, diagram.id), JSON.stringify(viewport)); } catch { /* convenience only */ } }}
      proOptions={{ hideAttribution: true }} aria-label={`Diagram ${diagram.name}`}>
      <Background variant={BackgroundVariant.Dots} gap={16} size={1} className="diagram-background" />
      <MiniMap pannable zoomable className="diagram-minimap" ariaLabel="Diagram overview" />
      <Controls className="diagram-controls" showInteractive={false} />
    </ReactFlow>
    {menu && <ContextMenu label={`${findTable(document, menu.placement.objectId)?.table.definition.name ?? 'Table'} actions`} x={menu.x} y={menu.y}
      items={[
        { id: 'edit', label: 'Edit Table…' },
        { id: 'collapse', label: menu.placement.collapsed ? 'Expand' : 'Collapse', separatorBefore: true },
        { id: 'lock', label: menu.placement.locked ? 'Unlock Position' : 'Lock Position' },
        { id: 'remove', label: 'Remove from Diagram', separatorBefore: true },
        { id: 'delete', label: 'Delete Table from Model…' },
      ]}
      onChoose={(action: PlacementAction) => {
        const { placement } = menu;
        setMenu(null);
        if (action === 'edit') onEditTable(placement.objectId); else onPlacementAction(placement, action);
      }}
      onClose={() => setMenu(null)} />}
  </div>;
}
