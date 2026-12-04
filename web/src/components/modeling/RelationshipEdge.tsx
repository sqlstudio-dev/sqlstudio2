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

import { memo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { BaseEdge, EdgeLabelRenderer, useInternalNode, type Edge, type EdgeProps, type InternalNode } from '@xyflow/react';
import type { Relationship } from '../../modeling/relationships';
import { connectionSides, midpoint, orthogonalRoute, pathData, type Anchor, type Point, type Side } from '../../modeling/routing';
import { useCanvas } from './canvasContext';

export interface RelationshipEdgeData extends Record<string, unknown> {
  relationship: Relationship;
  /** The column rows the path attaches to; null attaches to the header. */
  parentColumnId: string | null;
  childColumnId: string | null;
  /** The index among relationships between the same two tables, to keep parallel paths apart. */
  lane: number;
  label: string;
  /** A relationship of a selected table. */
  highlighted: boolean;
  bends: Point[];
}
export type RelationshipFlowEdge = Edge<RelationshipEdgeData, 'relationship'>;

type EndKind = 'one' | 'zero-or-one' | 'zero-or-many';
const HEADER_Y = 16;

/** Where a path meets a table: the row of `columnId` on the given side, or the header when the row is not shown. */
function anchorOf(node: InternalNode, columnId: string | null, side: Side): Anchor {
  const bounds = side === 'right' ? node.internals.handleBounds?.source : node.internals.handleBounds?.target;
  const suffix = side === 'right' ? 'r' : 'l';
  const handle = bounds?.find((item) => item.id === `${columnId}:${suffix}`) ?? bounds?.find((item) => item.id === `table:${suffix}`);
  const { x, y } = node.internals.positionAbsolute;
  return { side, x: side === 'right' ? x + (node.measured.width ?? 0) : x, y: y + (handle ? handle.y + handle.height / 2 : HEADER_Y) };
}

/** Crow's Foot end: bars for "one", a circle for "zero", the foot for "many". */
function EndMarker({ at, kind }: { at: Anchor; kind: EndKind }) {
  const out = at.side === 'right' ? 1 : -1;
  const x = (offset: number) => at.x + out * offset;
  const bar = (offset: number) => <line x1={x(offset)} y1={at.y - 6} x2={x(offset)} y2={at.y + 6} />;
  return <g className="relationship-marker" aria-hidden="true">
    {kind === 'one' && <>{bar(7)}{bar(12)}</>}
    {kind === 'zero-or-one' && <>{bar(7)}<circle cx={x(16)} cy={at.y} r={4} /></>}
    {kind === 'zero-or-many' && <>
      <line x1={x(12)} y1={at.y} x2={x(0)} y2={at.y - 6} /><line x1={x(12)} y1={at.y} x2={x(0)} y2={at.y + 6} />
      <circle cx={x(17)} cy={at.y} r={4} />
    </>}
  </g>;
}

/**
 * A relationship drawn the Crow's Foot way: an orthogonal path from the referenced key's row in the parent to the foreign
 * key's row in the child, solid when identifying and dashed otherwise. Selected, its bends can be dragged and a bend
 * double-clicked to remove it (bends are added from the context menu). Each finished change is one model edit.
 */
export const RelationshipEdge = memo(function RelationshipEdge({ id, source, target, data, selected }: EdgeProps<RelationshipFlowEdge>) {
  const parent = useInternalNode(source);
  const child = useInternalNode(target);
  const canvas = useCanvas();
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState<Point[] | null>(null);
  const draggedBend = useRef<number | null>(null);
  if (!parent || !child || !data) return null;

  const { relationship } = data;
  const box = (node: InternalNode) => ({ x: node.internals.positionAbsolute.x, width: node.measured.width ?? 0 });
  const [parentSide, childSide] = connectionSides(box(parent), box(child), source === target);
  const start = anchorOf(parent, data.parentColumnId, parentSide);
  const end = anchorOf(child, data.childColumnId, childSide);
  const bends = dragging ?? data.bends;
  const points = orthogonalRoute(start, end, bends, 26 + data.lane * 10, data.lane);
  const label = midpoint(points);
  const active = selected || hovered || data.highlighted;
  const className = `relationship-path${relationship.identifying ? ' identifying' : ' non-identifying'}${active ? ' active' : ''}`;

  const moveBend = (event: ReactPointerEvent) => {
    if (draggedBend.current === null) return;
    const point = canvas.toFlow({ x: event.clientX, y: event.clientY });
    setDragging((current) => (current ?? bends).map((bend, index) => index === draggedBend.current ? { x: Math.round(point.x), y: Math.round(point.y) } : bend));
  };
  const dropBend = (event: ReactPointerEvent) => {
    if (draggedBend.current === null) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    draggedBend.current = null;
    if (dragging) canvas.onRoute(relationship.id, dragging);
    setDragging(null);
  };

  return <>
    <g onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
      <BaseEdge id={id} path={pathData(points)} className={className} interactionWidth={14} />
      <g className={`relationship-ends${active ? ' active' : ''}`}>
        <EndMarker at={start} kind={relationship.optional ? 'zero-or-one' : 'one'} />
        <EndMarker at={end} kind={relationship.oneToOne ? 'zero-or-one' : 'zero-or-many'} />
      </g>
    </g>
    <EdgeLabelRenderer>
      {(canvas.showLabels || active) && <div data-edge-id={id} className={`relationship-label${active ? ' active' : ''}`}
        style={{ transform: `translate(-50%, -50%) translate(${label.x}px, ${label.y}px)` }}>{data.label}</div>}
      {selected && bends.map((bend, index) => <div key={index} className="relationship-bend nodrag nopan" role="button" tabIndex={-1}
        aria-label={`Bend ${index + 1} of ${relationship.name}`} title="Drag to move; double-click to remove"
        style={{ transform: `translate(-50%, -50%) translate(${bend.x}px, ${bend.y}px)` }}
        onPointerDown={(event) => { event.stopPropagation(); draggedBend.current = index; event.currentTarget.setPointerCapture(event.pointerId); }}
        onPointerMove={moveBend} onPointerUp={dropBend}
        onDoubleClick={(event) => { event.stopPropagation(); canvas.onRoute(relationship.id, bends.filter((_bend, other) => other !== index)); }} />)}
    </EdgeLabelRenderer>
  </>;
});
