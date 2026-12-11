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

import type { ModelDocument } from '../models/modeling';
import { layerContents, layerPlacements, notePlacements, type Box } from './annotations';
import { tablePlacements, withDiagram } from './diagram';
import type { CommandResult } from './modelCommands';
import { modelRelationships } from './relationships';

export type LayoutDirection = 'LR' | 'TB';
export interface LayoutOptions {
  /** LR puts parents left of their children, TB above them. */
  direction: LayoutDirection;
  /** Gap between neighbouring tables of one rank. */
  nodeSpacing: number;
  /** Gap between ranks. */
  rankSpacing: number;
}
export interface LayoutNode { id: string; width: number; height: number }
/** A dependency: `from` (the parent) is placed in an earlier rank than `to` (the child) where cycles allow. */
export interface LayoutEdge { from: string; to: string }

export const DEFAULT_LAYOUT: LayoutOptions = { direction: 'LR', nodeSpacing: 40, rankSpacing: 120 };
const SWEEPS = 8;

/**
 * A layered (Sugiyama-style) layout: cycles are broken, nodes ranked by longest path from their parents, ordered within
 * ranks by the barycentres of their neighbours to reduce crossings, then given coordinates. Connected groups are laid out
 * separately and stacked; unconnected nodes are gridded after them. Positions are top-left corners from (0, 0).
 * Deterministic: the same input always gives the same result.
 */
export function layeredLayout(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[], options: LayoutOptions): Map<string, { x: number; y: number }> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const unique = new Set<string>();
  const links = edges.filter((edge) => {
    const key = `${edge.from}\u0000${edge.to}`;
    if (edge.from === edge.to || !byId.has(edge.from) || !byId.has(edge.to) || unique.has(key)) return false;
    unique.add(key);
    return true;
  });
  const neighbours = new Map(nodes.map((node) => [node.id, new Set<string>()]));
  for (const edge of links) { neighbours.get(edge.from)!.add(edge.to); neighbours.get(edge.to)!.add(edge.from); }

  // Connected groups in input order.
  const order = new Map(nodes.map((item, index) => [item.id, index]));
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const node of nodes) {
    if (seen.has(node.id)) continue;
    const group: string[] = [];
    const stack = [node.id];
    seen.add(node.id);
    while (stack.length) {
      const id = stack.pop()!;
      group.push(id);
      for (const next of neighbours.get(id)!) if (!seen.has(next)) { seen.add(next); stack.push(next); }
    }
    groups.push(group.sort((left, right) => order.get(left)! - order.get(right)!));
  }

  const horizontal = options.direction === 'LR';
  const main = (node: LayoutNode) => horizontal ? node.width : node.height;
  const cross = (node: LayoutNode) => horizontal ? node.height : node.width;
  const positions = new Map<string, { x: number; y: number }>();
  const place = (id: string, along: number, across: number) => positions.set(id, horizontal ? { x: along, y: across } : { x: across, y: along });

  let offset = 0;
  const connected = groups.filter((group) => group.length > 1).sort((left, right) => right.length - left.length);
  for (const group of connected) {
    const ranks = orderedRanks(group, links.filter((edge) => group.includes(edge.from)), neighbours);
    const extents = ranks.map((rank) => rank.reduce((sum, id) => sum + cross(byId.get(id)!), 0) + options.nodeSpacing * (rank.length - 1));
    const widest = Math.max(...extents);
    let along = 0;
    ranks.forEach((rank, index) => {
      let across = offset + (widest - extents[index]) / 2;
      for (const id of rank) { place(id, along, across); across += cross(byId.get(id)!) + options.nodeSpacing; }
      along += Math.max(...rank.map((id) => main(byId.get(id)!))) + options.rankSpacing;
    });
    offset += widest + options.nodeSpacing * 2;
  }

  // Unconnected nodes: a grid of rows across the main axis, after the connected groups.
  const singles = groups.filter((group) => group.length === 1).map(([id]) => byId.get(id)!);
  const perRow = Math.max(1, Math.ceil(Math.sqrt(singles.length)));
  for (let start = 0; start < singles.length; start += perRow) {
    const row = singles.slice(start, start + perRow);
    let along = 0;
    for (const node of row) { place(node.id, along, offset); along += main(node) + options.nodeSpacing; }
    offset += Math.max(...row.map(cross)) + options.nodeSpacing;
  }
  return positions;
}

/** Ranks of one connected group, each ordered to reduce crossings. */
function orderedRanks(group: readonly string[], edges: readonly LayoutEdge[], neighbours: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  // Break cycles: a depth-first search drops edges back to a node still on the path.
  const children = new Map(group.map((id) => [id, [] as string[]]));
  for (const edge of edges) children.get(edge.from)!.push(edge.to);
  const state = new Map<string, 'active' | 'done'>();
  const kept: LayoutEdge[] = [];
  const visit = (root: string) => {
    const stack: { id: string; next: number }[] = [{ id: root, next: 0 }];
    state.set(root, 'active');
    while (stack.length) {
      const frame = stack.at(-1)!;
      const outgoing = children.get(frame.id)!;
      if (frame.next >= outgoing.length) { state.set(frame.id, 'done'); stack.pop(); continue; }
      const to = outgoing[frame.next++];
      const status = state.get(to);
      if (status === 'active') continue;
      kept.push({ from: frame.id, to });
      if (!status) { state.set(to, 'active'); stack.push({ id: to, next: 0 }); }
    }
  };
  for (const id of group) if (!state.has(id)) visit(id);

  // Longest-path ranks in topological order.
  const incoming = new Map(group.map((id) => [id, 0]));
  const outgoing = new Map(group.map((id) => [id, [] as string[]]));
  for (const edge of kept) { incoming.set(edge.to, incoming.get(edge.to)! + 1); outgoing.get(edge.from)!.push(edge.to); }
  const rank = new Map(group.map((id) => [id, 0]));
  const queue = group.filter((id) => incoming.get(id) === 0);
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index];
    for (const next of outgoing.get(id)!) {
      rank.set(next, Math.max(rank.get(next)!, rank.get(id)! + 1));
      incoming.set(next, incoming.get(next)! - 1);
      if (incoming.get(next) === 0) queue.push(next);
    }
  }
  const ranks: string[][] = [];
  for (const id of group) (ranks[rank.get(id)!] ??= []).push(id);
  const layers = ranks.filter(Boolean);

  // Barycentre sweeps, down then up: each node moves towards the mean position of its neighbours in the other ranks.
  const position = new Map<string, number>();
  const record = () => layers.forEach((layer) => layer.forEach((id, index) => position.set(id, (index + 0.5) / layer.length)));
  record();
  for (let sweep = 0; sweep < SWEEPS; sweep += 1) {
    const downward = sweep % 2 === 0;
    const sequence = downward ? layers.slice(1) : layers.slice(0, -1).reverse();
    for (const layer of sequence) {
      const level = rank.get(layer[0])!;
      const centre = new Map(layer.map((id) => {
        const near = [...neighbours.get(id)!].filter((other) => rank.has(other) && (downward ? rank.get(other)! < level : rank.get(other)! > level));
        return [id, near.length ? near.reduce((sum, other) => sum + position.get(other)!, 0) / near.length : position.get(id)!];
      }));
      layer.sort((left, right) => centre.get(left)! - centre.get(right)! || position.get(left)! - position.get(right)!);
      layer.forEach((id, index) => position.set(id, (index + 0.5) / layer.length));
    }
  }
  return layers;
}

const LAYER_PADDING = { side: 32, top: 44 };

/**
 * Auto Arrange: lays out a diagram's tables (or only the selected ones) along their relationships. Locked tables stay;
 * the arrangement starts where the arranged tables were. Layers that held arranged tables are refitted around them, and
 * notes in those layers move with them. One edit, so one undo step; it never runs by itself.
 */
export function arrangeDiagram(document: ModelDocument, diagramId: string, sizes: ReadonlyMap<string, { width: number; height: number }>,
  options: LayoutOptions, selection: readonly string[] | null): CommandResult {
  const diagram = document.diagrams.find((item) => item.id === diagramId);
  if (!diagram) return { error: 'The diagram no longer exists.' };
  const size = (id: string) => sizes.get(id) ?? { width: 240, height: 120 };
  const tables = tablePlacements(diagram).filter((placement) => !placement.locked && (!selection || selection.includes(placement.id)));
  if (tables.length < 2) return { error: selection ? 'Select at least two unlocked tables to arrange.' : 'There is nothing to arrange: place at least two unlocked tables.' };
  const placementOf = new Map(tables.map((placement) => [placement.objectId, placement.id]));
  const edges = modelRelationships(document).flatMap((relationship) => {
    const from = placementOf.get(relationship.parentTableId);
    const to = placementOf.get(relationship.childTableId);
    return from && to ? [{ from, to }] : [];
  });
  const result = layeredLayout(tables.map((placement) => ({ id: placement.id, ...size(placement.id) })), edges, options);
  const origin = { x: Math.min(...tables.map((placement) => placement.x)), y: Math.min(...tables.map((placement) => placement.y)) };
  const moved = new Map([...result].map(([id, point]) => [id, { x: Math.round(origin.x + point.x), y: Math.round(origin.y + point.y) }]));

  // Layers holding arranged tables are refitted around their tables' new places; notes inside move along.
  const boxes = new Map<string, Box & { kind: string }>([
    ...tablePlacements(diagram).map((placement) => [placement.id, { kind: 'table', x: placement.x, y: placement.y, ...size(placement.id) }] as const),
    ...notePlacements(diagram).map((note) => [note.id, { kind: 'note', x: note.x, y: note.y, width: note.width, height: note.height }] as const),
  ]);
  const layerBoxes = new Map<string, Box>();
  const noteMoves = new Map<string, { x: number; y: number }>();
  for (const layer of layerPlacements(diagram)) {
    if (layer.locked) continue;
    const contents = layerContents(layer, boxes);
    const arranged = contents.filter((id) => moved.has(id));
    if (!arranged.length) continue;
    const placed = arranged.map((id) => ({ ...moved.get(id)!, ...size(id) }));
    const x = Math.min(...placed.map((box) => box.x)) - LAYER_PADDING.side;
    const y = Math.min(...placed.map((box) => box.y)) - LAYER_PADDING.top;
    const width = Math.max(...placed.map((box) => box.x + box.width)) + LAYER_PADDING.side - x;
    const height = Math.max(...placed.map((box) => box.y + box.height)) + LAYER_PADDING.side - y;
    layerBoxes.set(layer.id, { x, y, width, height });
    for (const id of contents) {
      const note = boxes.get(id);
      if (note?.kind === 'note' && !noteMoves.has(id)) noteMoves.set(id, { x: Math.round(note.x + x - layer.x), y: Math.round(note.y + y - layer.y) });
    }
  }
  const lockedNotes = new Set(notePlacements(diagram).filter((note) => note.locked).map((note) => note.id));
  return withDiagram(document, diagramId, (current) => ({ ...current, placements: current.placements.map((item) => {
    const id = String(item.id);
    const point = moved.get(id) ?? (lockedNotes.has(id) ? undefined : noteMoves.get(id));
    if (point) return { ...item, ...point };
    const box = layerBoxes.get(id);
    return box ? { ...item, ...box } : item;
  }) }));
}
