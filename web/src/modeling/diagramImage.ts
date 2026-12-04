import type { Edge, Viewport } from '@xyflow/react';
import type { Box } from './annotations';
import tableIcon from '../assets/schema-icons/table.svg?raw';

export interface ImageOptions {
  scope: 'diagram' | 'selection' | 'viewport';
  scale: number;
  grid: boolean;
  transparent: boolean;
}

const namespace = 'http://www.w3.org/2000/svg';
function svg(tag: string, attributes: Record<string, string | number> = {}) {
  const element = document.createElementNS(namespace, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  return element;
}

/** Project the mounted diagram into standalone SVG primitives. React Flow also mounts offscreen nodes and paths. */
export function diagramImage(canvas: HTMLElement, viewport: Viewport, edges: Edge[], selection: readonly string[], options: ImageOptions) {
  const frame = canvas.getBoundingClientRect();
  const inScope = (rect: DOMRect) => rect.width > 0 && (options.scope !== 'viewport' ||
    rect.right >= frame.left && rect.left <= frame.right && rect.bottom >= frame.top && rect.top <= frame.bottom);
  const project = (rect: DOMRect): Box => ({
    x: (rect.left - frame.left - viewport.x) / viewport.zoom, y: (rect.top - frame.top - viewport.y) / viewport.zoom,
    width: rect.width / viewport.zoom, height: rect.height / viewport.zoom,
  });
  const selected = new Set(selection);
  const included = (id: string) => options.scope !== 'selection' || selected.has(id);
  const includedEdges = new Set(edges.filter(edge => included(edge.id) || selected.has(edge.source) && selected.has(edge.target)).map(edge => edge.id));
  const layers = svg('g'), paths = svg('g'), nodes = svg('g'), labels = svg('g');
  const boxes: Box[] = [];
  const tableGlyph = new DOMParser().parseFromString(tableIcon, 'image/svg+xml').documentElement;

  function panel(element: Element, parent: Element) {
    const box = project(element.getBoundingClientRect());
    const style = getComputedStyle(element);
    parent.append(svg('rect', { ...box, rx: parseFloat(style.borderRadius) || 0, fill: style.backgroundColor,
      stroke: style.borderLeftColor, 'stroke-width': parseFloat(style.borderLeftWidth) || 0,
      'stroke-dasharray': style.borderLeftStyle === 'dashed' ? '6 4' : 'none' }));
    if (element.matches('.model-table-header')) parent.append(svg('rect', { ...box, height: parseFloat(style.borderTopWidth), fill: style.borderTopColor }));
  }

  // Use browser line breaks for notes and the actual measured positions of the aligned column names and types.
  function textRuns(element: Element, parent: Element) {
    const style = getComputedStyle(element);
    const box = project(element.getBoundingClientRect());
    if (!box.width || !box.height) return;
    const clip = svg('svg', { ...box, viewBox: [box.x, box.y, box.width, box.height].join(' '), overflow: 'hidden' });
    const range = document.createRange();
    for (const child of element.childNodes) {
      if (child.nodeType !== Node.TEXT_NODE) continue;
      const value = child.textContent ?? '';
      let start = 0;
      while (start < value.length) {
        range.setStart(child, start);
        range.setEnd(child, value.length);
        // Find the longest prefix on the first rendered line (including browser-wrapped long words).
        let end = value.length;
        if (range.getClientRects().length > 1) {
          let low = start + 1, high = end;
          while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            range.setEnd(child, mid);
            if (range.getClientRects().length <= 1) low = mid; else high = mid - 1;
          }
          end = low;
          range.setEnd(child, end);
        }
        const line = project(range.getBoundingClientRect());
        const run = svg('text', { x: line.x, y: line.y + line.height / 2, 'dominant-baseline': 'central',
          'font-family': style.fontFamily, 'font-size': style.fontSize, 'font-weight': style.fontWeight,
          'font-style': style.fontStyle, fill: style.color, 'xml:space': 'preserve' });
        run.textContent = value.slice(start, end);
        clip.append(run);
        start = end;
      }
    }
    parent.append(clip);
  }

  const wrappers = [...canvas.querySelectorAll<HTMLElement>('.react-flow__node[data-id]')]
    .sort((a, b) => Number(a.style.zIndex) - Number(b.style.zIndex));
  for (const wrapper of wrappers) {
    if (!included(wrapper.dataset.id!)) continue;
    const card = wrapper.querySelector('.model-table-node, .model-layer, .model-note');
    if (!card || !inScope(card.getBoundingClientRect())) continue;
    const group = svg('g');
    boxes.push(project(card.getBoundingClientRect()));
    panel(card, group);
    for (const header of card.querySelectorAll('.model-table-header, .model-layer-title')) panel(header, group);
    for (const icon of card.querySelectorAll('img[data-icon="table"], svg.lucide')) {
      const copy = (icon.matches('img') ? tableGlyph : icon).cloneNode(true) as SVGElement;
      for (const [key, value] of Object.entries(project(icon.getBoundingClientRect()))) copy.setAttribute(key, String(value));
      copy.setAttribute('color', getComputedStyle(icon).color);
      group.append(copy);
    }
    for (const label of card.querySelectorAll('.model-table-name, small, .model-row-name, .model-row-type, .model-row-flags, .model-table-empty, .model-layer-title, .model-note p:not(.model-note-empty)')) textRuns(label, group);
    (card.matches('.model-layer') ? layers : nodes).append(group);
  }
  for (const edge of canvas.querySelectorAll<SVGGElement>('.react-flow__edge[data-id]')) {
    if (!includedEdges.has(edge.dataset.id!)) continue;
    const path = edge.querySelector('.relationship-path');
    if (!path || !inScope(edge.getBoundingClientRect())) continue;
    boxes.push(project(edge.getBoundingClientRect()));
    for (const shape of edge.querySelectorAll('.relationship-path, .relationship-marker line, .relationship-marker circle')) {
      const copy = shape.cloneNode(false) as SVGElement;
      for (const attr of ['class', 'id', 'style']) copy.removeAttribute(attr);
      const style = getComputedStyle(shape);
      for (const property of ['stroke', 'stroke-width', 'stroke-dasharray', 'fill']) copy.setAttribute(property, style.getPropertyValue(property));
      paths.append(copy);
    }
  }
  for (const label of canvas.querySelectorAll<HTMLElement>('.relationship-label[data-edge-id]')) {
    if (!includedEdges.has(label.dataset.edgeId!) || !inScope(label.getBoundingClientRect())) continue;
    boxes.push(project(label.getBoundingClientRect()));
    panel(label, labels);
    textRuns(label, labels);
  }
  let bounds = project(frame);
  if (options.scope !== 'viewport') {
    if (!boxes.length) throw new Error('There are no visible objects to export in this scope.');
    const x = boxes.reduce((min, b) => Math.min(min, b.x), Infinity) - 16;
    const y = boxes.reduce((min, b) => Math.min(min, b.y), Infinity) - 16;
    bounds = { x, y, width: boxes.reduce((max, b) => Math.max(max, b.x + b.width), -Infinity) + 16 - x,
      height: boxes.reduce((max, b) => Math.max(max, b.y + b.height), -Infinity) + 16 - y };
  }
  const pixels = options.scope === 'viewport' ? frame : bounds;
  const width = Math.ceil(pixels.width * options.scale), height = Math.ceil(pixels.height * options.scale);
  const root = svg('svg', { width, height, viewBox: [bounds.x, bounds.y, bounds.width, bounds.height].join(' ') });
  const theme = getComputedStyle(canvas);
  if (!options.transparent) root.append(svg('rect', { ...bounds, fill: theme.getPropertyValue('--st-surface').trim() || '#1e1e1e' }));
  if (options.grid) {
    const pattern = svg('pattern', { id: 'grid', width: 16, height: 16, patternUnits: 'userSpaceOnUse' });
    pattern.append(svg('circle', { cx: 1, cy: 1, r: 1, fill: theme.getPropertyValue('--st-muted').trim() || '#808080' }));
    const defs = svg('defs');
    defs.append(pattern);
    root.append(defs, svg('rect', { ...bounds, fill: 'url(#grid)' }));
  }
  root.append(layers, paths, nodes, labels);
  return { width, height, blob: new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml;charset=utf-8' }) };
}

export async function diagramPng(image: ReturnType<typeof diagramImage>): Promise<Blob> {
  if (image.width > 16384 || image.height > 16384 || image.width * image.height > 32_000_000)
    throw new Error('This PNG is too large. Choose a smaller scale, selection, or SVG.');
  const url = URL.createObjectURL(image.blob);
  try {
    const bitmap = new Image();
    bitmap.src = url;
    await bitmap.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('PNG rendering is unavailable.');
    context.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG encoding failed.')), 'image/png'));
  } finally { URL.revokeObjectURL(url); }
}
