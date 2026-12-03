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

import { createContext, useContext } from 'react';
import type { Box } from '../../modeling/annotations';
import type { Point } from '../../modeling/routing';

/** What custom nodes and edges of a diagram can ask of it; each request becomes one model edit. */
export interface CanvasCallbacks {
  /** Sets a relationship's bends on this diagram (an empty list returns it to automatic routing). */
  onRoute: (keyId: string, points: Point[]) => void;
  /** A note or layer was resized. */
  onResize: (id: string, box: Box) => void;
  onNoteText: (id: string, text: string) => void;
  /** Converts a screen position to diagram coordinates. */
  toFlow: (point: Point) => Point;
  /** Whether relationship names show always, or only on hover and selection. */
  showLabels: boolean;
}

export const CanvasContext = createContext<CanvasCallbacks | null>(null);

export function useCanvas(): CanvasCallbacks {
  const canvas = useContext(CanvasContext);
  if (!canvas) throw new Error('Diagram nodes and edges must render inside DiagramCanvas.');
  return canvas;
}
