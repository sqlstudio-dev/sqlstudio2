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

import type { ModelDiagram, ModelDocument } from '../models/modeling';
import { withDiagram } from './diagram';
import type { CommandResult } from './modelCommands';

/** Notes and layers belong to a diagram only: they document and group, and never generate DDL. */
export interface Box { x: number; y: number; width: number; height: number }

export interface NotePlacement extends Box {
  id: string; kind: 'note';
  text: string;
  /** Background colour; null uses the theme's note colour. */
  color: string | null;
  fontSize: number;
  locked: boolean;
}

export type LayerBorder = 'solid' | 'dashed' | 'none';
export interface LayerPlacement extends Box {
  id: string; kind: 'layer';
  title: string;
  color: string;
  /** Fill opacity, 0–1. */
  opacity: number;
  border: LayerBorder;
  locked: boolean;
  /** A hidden layer hides itself and what it contains. */
  hidden: boolean;
}

export const NOTE_COLORS = ['#fff4b8', '#d8f0d0', '#d6e8fb', '#f6dce8', '#eadff8', '#f1f1f1'];
export const LAYER_COLORS = ['#3b82c4', '#2f9e8f', '#7a5cc2', '#c0663a', '#b8913a', '#c14f6d', '#5f8f3c', '#6b7280'];
export const NOTE_FONT_SIZES = [11, 12, 14, 16, 20, 24];
export const MIN_NOTE = { width: 120, height: 60 };
export const MIN_LAYER = { width: 160, height: 100 };

const number = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const isPositioned = (item: Record<string, unknown>) => typeof item.id === 'string' && typeof item.x === 'number' && typeof item.y === 'number';

export const notePlacements = (diagram: ModelDiagram): NotePlacement[] => diagram.placements
  .filter((item) => item.kind === 'note' && isPositioned(item))
  .map((item) => ({ id: item.id as string, kind: 'note', x: item.x as number, y: item.y as number,
    width: Math.max(MIN_NOTE.width, number(item.width, 200)), height: Math.max(MIN_NOTE.height, number(item.height, 120)),
    text: typeof item.text === 'string' ? item.text : '', color: typeof item.color === 'string' ? item.color : null,
    fontSize: clamp(number(item.fontSize, 12), 8, 48), locked: item.locked === true }));

/** Layers in stacking order: later ones are drawn above earlier ones (all of them below tables and notes). */
export const layerPlacements = (diagram: ModelDiagram): LayerPlacement[] => diagram.placements
  .filter((item) => item.kind === 'layer' && isPositioned(item))
  .map((item) => ({ id: item.id as string, kind: 'layer', x: item.x as number, y: item.y as number,
    width: Math.max(MIN_LAYER.width, number(item.width, 400)), height: Math.max(MIN_LAYER.height, number(item.height, 300)),
    title: typeof item.title === 'string' ? item.title : '', color: typeof item.color === 'string' ? item.color : LAYER_COLORS[0],
    opacity: clamp(number(item.opacity, 0.12), 0, 1), border: item.border === 'dashed' || item.border === 'none' ? item.border : 'solid',
    locked: item.locked === true, hidden: item.hidden === true }));

const rounded = (box: Box): Box => ({ x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) });

export function addNote(document: ModelDocument, diagramId: string, id: string, x: number, y: number, text = ''): CommandResult {
  const note: NotePlacement = { id, kind: 'note', ...rounded({ x, y, width: 200, height: 120 }), text, color: null, fontSize: 12, locked: false };
  return withDiagram(document, diagramId, (diagram) => ({ ...diagram, placements: [...diagram.placements, { ...note }] }));
}

/** Adds a layer; new layers go to the top of the layer stack. */
export function addLayer(document: ModelDocument, diagramId: string, id: string, box: Box, title = 'Layer'): CommandResult {
  const size = { width: Math.max(MIN_LAYER.width, box.width), height: Math.max(MIN_LAYER.height, box.height) };
  const layer: LayerPlacement = { id, kind: 'layer', ...rounded({ ...box, ...size }), title, color: LAYER_COLORS[0], opacity: 0.12, border: 'solid', locked: false, hidden: false };
  return withDiagram(document, diagramId, (diagram) => ({ ...diagram, placements: [...diagram.placements, { ...layer }] }));
}

export type NotePatch = Partial<Pick<NotePlacement, 'text' | 'color' | 'fontSize' | 'locked'>>;
export type LayerPatch = Partial<Pick<LayerPlacement, 'title' | 'color' | 'opacity' | 'border' | 'locked' | 'hidden'>>;

/** Changes a note's or layer's properties. */
export function updateAnnotation(document: ModelDocument, diagramId: string, id: string, patch: NotePatch | LayerPatch): CommandResult {
  return withDiagram(document, diagramId, (diagram) => diagram.placements.some((item) => item.id === id && (item.kind === 'note' || item.kind === 'layer'))
    ? { ...diagram, placements: diagram.placements.map((item) => item.id === id ? { ...item, ...patch } : item) }
    : 'The note or layer is no longer on the diagram.');
}

/** Sets a note's or layer's box (one edit per resize); locked ones keep theirs. */
export function resizeAnnotation(document: ModelDocument, diagramId: string, id: string, box: Box): CommandResult {
  return withDiagram(document, diagramId, (diagram) => {
    const item = diagram.placements.find((placement) => placement.id === id);
    if (!item || (item.kind !== 'note' && item.kind !== 'layer')) return 'The note or layer is no longer on the diagram.';
    if (item.locked === true) return 'Unlock it to resize it.';
    const minimum = item.kind === 'note' ? MIN_NOTE : MIN_LAYER;
    const next = rounded({ ...box, width: Math.max(minimum.width, box.width), height: Math.max(minimum.height, box.height) });
    return { ...diagram, placements: diagram.placements.map((placement) => placement.id === id ? { ...placement, ...next } : placement) };
  });
}

export type StackMove = 'front' | 'forward' | 'backward' | 'back';

/** Moves a layer in the layer stack; other placements keep their order. */
export function stackLayer(document: ModelDocument, diagramId: string, id: string, move: StackMove): CommandResult {
  return withDiagram(document, diagramId, (diagram) => {
    const layers = diagram.placements.filter((item) => item.kind === 'layer');
    const from = layers.findIndex((item) => item.id === id);
    if (from < 0) return 'The layer is no longer on the diagram.';
    const to = move === 'front' ? layers.length - 1 : move === 'back' ? 0 : clamp(from + (move === 'forward' ? 1 : -1), 0, layers.length - 1);
    if (to === from) return diagram;
    const order = [...layers];
    const [layer] = order.splice(from, 1);
    order.splice(to, 0, layer);
    // Layers take the slots layers had, so tables, notes and routes stay where they were in the list.
    let next = 0;
    return { ...diagram, placements: diagram.placements.map((item) => item.kind === 'layer' ? order[next++] : item) };
  });
}

const centre = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
const inside = (point: { x: number; y: number }, box: Box) => point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height;

/**
 * What a layer contains: objects whose centre lies inside it, given each object's box (tables are sized by the canvas).
 * Layers are contained only when they lie wholly inside, so overlapping layers do not drag each other along.
 */
export function layerContents(layer: Box & { id: string }, boxes: ReadonlyMap<string, Box & { kind: string }>): string[] {
  const contents: string[] = [];
  for (const [id, box] of boxes) {
    if (id === layer.id) continue;
    const contained = box.kind === 'layer'
      ? inside(box, layer) && inside({ x: box.x + box.width, y: box.y + box.height }, layer) && box.width * box.height < layer.width * layer.height
      : inside(centre(box), layer);
    if (contained) contents.push(id);
  }
  return contents;
}
