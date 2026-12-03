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


import { memo } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { KeyRound, Lock } from 'lucide-react';
import { SchemaIcon } from '../schema/SchemaIcon';

export interface TableNodeRow { id: string; name: string; type: string; primaryKey: boolean; notNull: boolean; unique: boolean; generated: boolean }
export interface TableNodeData extends Record<string, unknown> {
  tableId: string; name: string; schema: string; color: string | null; collapsed: boolean; locked: boolean; rows: TableNodeRow[];
}
export type TableFlowNode = Node<TableNodeData, 'table'>;

/**
 * A model table on the canvas: coloured header, then one aligned row per column with its type and key indicators.
 * Every column has stable handles on both sides (ids `<columnId>:l` and `<columnId>:r`) for relationships, and the header
 * has table handles (`table:l`, `table:r`) that collapsed cards and relationships without a shown row attach to.
 */
export const TableNode = memo(function TableNode({ data, selected }: NodeProps<TableFlowNode>) {
  const style = data.color ? { '--table-color': data.color } as React.CSSProperties : undefined;
  return <div className={`model-table-node${selected ? ' selected' : ''}`} style={style}>
    <header className="model-table-header">
      <SchemaIcon kind="table" />
      <span className="model-table-name">{data.name || '(unnamed)'}</span>
      <small>{data.schema}</small>
      {data.locked && <Lock size={11} aria-label="locked" />}
      <Handle type="target" position={Position.Left} id="table:l" className="model-handle" />
      <Handle type="source" position={Position.Right} id="table:r" className="model-handle" />
    </header>
    {!data.collapsed && <ul className="model-table-rows">
      {data.rows.map((row) => <li key={row.id} className="model-table-row">
        <Handle type="target" position={Position.Left} id={`${row.id}:l`} className="model-handle" />
        <span className="model-row-key" aria-hidden="true">{row.primaryKey ? <KeyRound size={10} /> : null}</span>
        <span className="model-row-name">{row.name || '(unnamed)'}</span>
        <span className="model-row-type">{row.type}</span>
        <span className="model-row-flags">{[row.primaryKey ? 'PK' : '', row.unique ? 'UQ' : '', row.notNull && !row.primaryKey ? 'NN' : '', row.generated ? 'G' : '']
          .filter(Boolean).join(' ')}</span>
        <Handle type="source" position={Position.Right} id={`${row.id}:r`} className="model-handle" />
      </li>)}
      {!data.rows.length && <li className="model-table-empty">No columns</li>}
    </ul>}
  </div>;
});
