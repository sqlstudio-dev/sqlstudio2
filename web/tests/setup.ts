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

import { configure } from '@testing-library/react';

// How long findBy and waitFor keep looking. The desktop helper is asked at real intervals of 100 ms, so an answer is on
// screen after about half a second; on a busy machine that passes the default limit of one second. Below `testTimeout`,
// so that a state that never comes is still reported as such.
configure({ asyncUtilTimeout: 10_000 });

// jsdom lacks the browser APIs the canvas chart relies on; provide inert stand-ins.
if (typeof window !== 'undefined') {
  if (!window.matchMedia) {
    window.matchMedia = (query: string) => ({
      matches: false, media: query, onchange: null, addListener: () => undefined, removeListener: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
    } as MediaQueryList);
  }
  if (!('ResizeObserver' in window)) {
    (window as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() { /* noop */ } unobserve() { /* noop */ } disconnect() { /* noop */ } };
  }
  const canvas = window.HTMLCanvasElement.prototype as HTMLCanvasElement & { getContext: unknown };
  const context = new Proxy({}, { get: (target, property) => property === 'measureText' ? () => ({ width: 10 }) : property === 'canvas' ? target : typeof property === 'string' && /^(get|create|is)/.test(property) ? () => ({}) : () => undefined });
  canvas.getContext = () => context as unknown as CanvasRenderingContext2D;
  window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,';
  if (!('Path2D' in window)) {
    (window as unknown as { Path2D: unknown }).Path2D = class { moveTo() { /* noop */ } lineTo() { /* noop */ } rect() { /* noop */ } arc() { /* noop */ } closePath() { /* noop */ } addPath() { /* noop */ } bezierCurveTo() { /* noop */ } quadraticCurveTo() { /* noop */ } };
    (globalThis as unknown as { Path2D: unknown }).Path2D = (window as unknown as { Path2D: unknown }).Path2D;
  }
}

// CodeMirror measures text with Range geometry, which jsdom does not implement.
if (typeof window !== 'undefined' && typeof Range !== 'undefined') {
  const emptyRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }) as DOMRect;
  if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = emptyRect;
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  }
  if (!document.elementFromPoint) document.elementFromPoint = () => null;
}

// React Flow reads the viewport transform with DOMMatrixReadOnly and SVG sizes with getBBox; jsdom has neither.
if (typeof window !== 'undefined') {
  if (!('DOMMatrixReadOnly' in window)) {
    class DOMMatrixReadOnly {
      m22: number;
      constructor(transform?: string) {
        const scale = /scale\(([^)]+)\)/.exec(transform ?? '')?.[1];
        this.m22 = scale ? Number(scale) : 1;
      }
    }
    (window as unknown as { DOMMatrixReadOnly: unknown }).DOMMatrixReadOnly = DOMMatrixReadOnly;
    (globalThis as unknown as { DOMMatrixReadOnly: unknown }).DOMMatrixReadOnly = DOMMatrixReadOnly;
  }
  if (typeof SVGElement !== 'undefined' && !(SVGElement.prototype as unknown as { getBBox?: unknown }).getBBox) {
    (SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () => ({ x: 0, y: 0, width: 0, height: 0 }) as DOMRect;
  }
}
