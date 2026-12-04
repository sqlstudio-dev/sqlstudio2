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

/** Orthogonal relationship paths: horizontal stubs out of the table sides, then right-angled segments. */
export interface Point { x: number; y: number }
export type Side = 'left' | 'right';
/** Where a path leaves or enters a table: a point on its left or right edge. */
export interface Anchor extends Point { side: Side }

const direction = (side: Side) => side === 'right' ? 1 : -1;
const stubOf = (anchor: Anchor, length: number): Point => ({ x: anchor.x + direction(anchor.side) * length, y: anchor.y });

/** Which sides two tables connect on: facing sides when they are apart, both right sides when they overlap or are one table. */
export function connectionSides(parent: { x: number; width: number }, child: { x: number; width: number }, self: boolean): [Side, Side] {
  if (self) return ['right', 'right'];
  if (child.x >= parent.x + parent.width) return ['right', 'left'];
  if (child.x + child.width <= parent.x) return ['left', 'right'];
  return ['right', 'right'];
}

/**
 * The corners of an orthogonal path from `source` to `target`. Without bends the path takes the obvious route between
 * the sides; with bends it turns at each one (in vertically, out horizontally), so dragging a bend moves the segments
 * around it. `stub` is
 * the length of the straight piece at each end; parallel relationships use different lengths to keep apart.
 */
export function orthogonalRoute(source: Anchor, target: Anchor, bends: readonly Point[], stub = 24, lane = 0): Point[] {
  const start = stubOf(source, stub);
  const end = stubOf(target, stub);
  const points: Point[] = [{ x: source.x, y: source.y }, start];
  if (bends.length) {
    let previous = start;
    // Into each bend vertically, out of it horizontally, so every bend is a corner of the path.
    for (const bend of bends) { points.push({ x: bend.x, y: previous.y }, bend); previous = bend; }
    points.push({ x: end.x, y: previous.y });
  } else if (source.side !== target.side) {
    const forward = (end.x - start.x) * direction(source.side) >= 0;
    if (forward && lane > 0 && Math.abs(start.y - end.y) < 4) {
      const y = Math.max(start.y, end.y) + 10 * lane;
      points.push({ x: start.x, y }, { x: end.x, y });
    } else if (forward) {
      const shift = Math.min(10 * lane, Math.abs(end.x - start.x) / 3);
      const middle = (start.x + end.x) / 2 + direction(source.side) * shift;
      points.push({ x: middle, y: start.y }, { x: middle, y: end.y });
    } else {
      // The target lies behind the source: go round between the two rows.
      const middle = Math.abs(start.y - end.y) < 2 * stub ? Math.max(start.y, end.y) + 2 * stub : (start.y + end.y) / 2;
      points.push({ x: start.x, y: middle }, { x: end.x, y: middle });
    }
  } else {
    // Same side: out past both, along, and back in (self-references and overlapping tables).
    const farSide = source.side === 'right' ? Math.max(start.x, end.x) : Math.min(start.x, end.x);
    if (Math.abs(source.y - target.y) < 4) {
      const outer = farSide + direction(source.side) * stub;
      const y = target.y + 2 * stub;
      points.push({ x: outer, y: start.y }, { x: outer, y }, { x: end.x, y });
    } else {
      points.push({ x: farSide, y: start.y }, { x: farSide, y: end.y });
    }
  }
  points.push(end, { x: target.x, y: target.y });
  return simplify(points);
}

/** Drops repeated points and middle points of straight runs. */
export function simplify(points: readonly Point[]): Point[] {
  const result: Point[] = [];
  for (const point of points) {
    const last = result.at(-1);
    if (last && Math.abs(last.x - point.x) < 0.5 && Math.abs(last.y - point.y) < 0.5) continue;
    const before = result.at(-2);
    if (before && last && ((Math.abs(before.x - last.x) < 0.5 && Math.abs(last.x - point.x) < 0.5) || (Math.abs(before.y - last.y) < 0.5 && Math.abs(last.y - point.y) < 0.5))) {
      result[result.length - 1] = point;
      continue;
    }
    result.push(point);
  }
  return result;
}

/** An SVG path through the corners, each corner rounded by up to `radius`. */
export function pathData(points: readonly Point[], radius = 6): string {
  if (!points.length) return '';
  let data = `M ${points[0].x} ${points[0].y}`;
  for (let index = 1; index < points.length; index += 1) {
    const point = points[index];
    const next = points[index + 1];
    if (!next) { data += ` L ${point.x} ${point.y}`; break; }
    const previous = points[index - 1];
    const round = Math.min(radius, distance(previous, point) / 2, distance(point, next) / 2);
    const into = towards(point, previous, round);
    const out = towards(point, next, round);
    data += ` L ${into.x} ${into.y} Q ${point.x} ${point.y} ${out.x} ${out.y}`;
  }
  return data;
}

const distance = (left: Point, right: Point) => Math.hypot(left.x - right.x, left.y - right.y);
function towards(from: Point, to: Point, length: number): Point {
  const total = distance(from, to);
  return total ? { x: from.x + ((to.x - from.x) * length) / total, y: from.y + ((to.y - from.y) * length) / total } : from;
}

/** The point halfway along the path, for its label. */
export function midpoint(points: readonly Point[]): Point {
  const lengths = points.slice(1).map((point, index) => distance(points[index], point));
  let remaining = lengths.reduce((sum, length) => sum + length, 0) / 2;
  for (let index = 0; index < lengths.length; index += 1) {
    if (remaining <= lengths[index]) return towards(points[index], points[index + 1], remaining);
    remaining -= lengths[index];
  }
  return points.at(-1) ?? { x: 0, y: 0 };
}

/** Where a new bend clicked at `point` goes among the existing ones: before the bend that ends the nearest segment. */
export function bendInsertIndex(source: Point, target: Point, bends: readonly Point[], point: Point): number {
  const stops = [source, ...bends, target];
  let best = 0;
  let nearest = Number.POSITIVE_INFINITY;
  for (let index = 0; index < stops.length - 1; index += 1) {
    const gap = segmentDistance(point, stops[index], stops[index + 1]);
    if (gap < nearest) { nearest = gap; best = index; }
  }
  return best;
}

function segmentDistance(point: Point, from: Point, to: Point): number {
  const length = distance(from, to) ** 2;
  if (!length) return distance(point, from);
  const share = Math.max(0, Math.min(1, ((point.x - from.x) * (to.x - from.x) + (point.y - from.y) * (to.y - from.y)) / length));
  return distance(point, { x: from.x + share * (to.x - from.x), y: from.y + share * (to.y - from.y) });
}
