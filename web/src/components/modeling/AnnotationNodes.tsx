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

import { memo, useState, type CSSProperties } from 'react';
import { NodeResizer, type Node, type NodeProps } from '@xyflow/react';
import { Lock } from 'lucide-react';
import { MIN_LAYER, MIN_NOTE, type LayerPlacement, type NotePlacement } from '../../modeling/annotations';
import { useCanvas } from './canvasContext';

export type NoteFlowNode = Node<{ note: NotePlacement }, 'note'>;
export type LayerFlowNode = Node<{ layer: LayerPlacement }, 'layer'>;

/** A sticky note: free text on the diagram, edited in place (double-click), resized from its corners when selected. */
export const NoteNode = memo(function NoteNode({ id, data: { note }, selected }: NodeProps<NoteFlowNode>) {
  const canvas = useCanvas();
  const [draft, setDraft] = useState<string | null>(null);
  const style = { ...(note.color ? { background: note.color } : {}), fontSize: note.fontSize } satisfies CSSProperties;
  return <div className={`model-note${selected ? ' selected' : ''}`} style={style} onDoubleClick={(event) => {
    if (note.locked) return;
    event.stopPropagation();
    setDraft(note.text);
  }}>
    <NodeResizer isVisible={selected && !note.locked} minWidth={MIN_NOTE.width} minHeight={MIN_NOTE.height} lineClassName="model-resize-line" handleClassName="model-resize-handle"
      onResizeEnd={(_event, box) => canvas.onResize(id, box)} />
    {note.locked && <Lock size={11} className="model-annotation-lock" aria-label="locked" />}
    {draft !== null
      ? <textarea className="nodrag nowheel" aria-label="Note text" autoFocus value={draft} onChange={(event) => setDraft(event.target.value)}
        onBlur={() => { if (draft !== note.text) canvas.onNoteText(id, draft); setDraft(null); }}
        onKeyDown={(event) => { event.stopPropagation(); if (event.key === 'Escape') setDraft(null); }} />
      : <p className={note.text ? undefined : 'model-note-empty'}>{note.text || 'Double-click to write'}</p>}
  </div>;
});

/**
 * A layer: a titled, tinted area that groups what lies on it. Moving it moves its contents; it sits below tables and
 * notes, and only its title takes pointer input so clicks inside reach what is on it.
 */
export const LayerNode = memo(function LayerNode({ id, data: { layer }, selected }: NodeProps<LayerFlowNode>) {
  const canvas = useCanvas();
  const style = { '--layer-color': layer.color, '--layer-opacity': `${Math.round(layer.opacity * 100)}%`, borderStyle: layer.border === 'none' ? 'none' : layer.border } as CSSProperties;
  return <div className={`model-layer${selected ? ' selected' : ''}`} style={style}>
    <NodeResizer isVisible={selected && !layer.locked} minWidth={MIN_LAYER.width} minHeight={MIN_LAYER.height} lineClassName="model-resize-line" handleClassName="model-resize-handle"
      onResizeEnd={(_event, box) => canvas.onResize(id, box)} />
    <header className="model-layer-title">{layer.title || 'Layer'}{layer.locked && <Lock size={11} aria-label="locked" />}</header>
  </div>;
});
