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

import type { CompletionSource } from '@codemirror/autocomplete';
import { AlertTriangle, Ban, CheckCircle2, Info, PenLine, XCircle } from 'lucide-react';
import { CodeEditor } from '../sql-editor/CodeEditor';
import { useEditorSettings } from '../../editor/persistence';
import type { ColumnMapping, ConversionMessage, ConversionStatus, ConvertedObject } from '../../models/migration';

export const CONVERSION_LABELS: Record<ConversionStatus | 'excluded', string> = {
  converted: 'Converted', warning: 'Needs review', unsupported: 'Unsupported', failed: 'Failed', 'manually-resolved': 'Edited by hand', excluded: 'Excluded',
};

export const objectStatus = (item: ConvertedObject): ConversionStatus | 'excluded' => item.excluded ? 'excluded' : item.status;

export function ConversionBadge({ status }: { status: ConversionStatus | 'excluded' }) {
  const icon = { converted: <CheckCircle2 size={12} />, warning: <AlertTriangle size={12} />, unsupported: <Ban size={12} />,
    failed: <XCircle size={12} />, 'manually-resolved': <PenLine size={12} />, excluded: <Ban size={12} /> }[status];
  return <span className={`conversion-badge conversion-${status}`}><span aria-hidden="true">{icon}</span> {CONVERSION_LABELS[status]}</span>;
}

export function ConversionMessages({ messages }: { messages: ConversionMessage[] }) {
  if (!messages.length) return <p className="migration-muted">No findings.</p>;
  return <ul className="conversion-messages">
    {messages.map((message, index) => <li key={index} className={`message-${message.severity}`}>
      {message.severity === 'error' ? <XCircle size={12} aria-label="Error" /> : message.severity === 'warning'
        ? <AlertTriangle size={12} aria-label="Warning" /> : <Info size={12} aria-label="Note" />}
      <span>{message.message}</span>
    </li>)}
  </ul>;
}

export function ColumnMappings({ columns }: { columns: ColumnMapping[] }) {
  if (!columns.length) return null;
  return <table className="migration-table conversion-columns">
    <thead><tr><th scope="col">Column</th><th scope="col">Source type</th><th scope="col">Target type</th><th scope="col">Notes</th></tr></thead>
    <tbody>{columns.map((column) => <tr key={column.id} className={column.lossy ? 'lossy' : column.review ? 'review' : ''}>
      <th scope="row">{column.name}</th><td><code>{column.sourceType}</code></td>
      <td><code>{column.targetType}</code>{column.lossy && <span className="migration-badge lossy">possible data loss</span>}</td>
      <td>{column.notes.map((note) => <p key={note}>{note}</p>)}</td>
    </tr>)}</tbody>
  </table>;
}

const noCompletion: CompletionSource = () => null;

/** The shared SQL editor for a script: read-only to view generated SQL, editable for manual SQL. */
export function SqlScript({ documentId, value, label, dialect, readOnly, onChange }: {
  documentId: string; value: string; label: string; dialect: string | undefined; readOnly: boolean; onChange?: (value: string) => void;
}) {
  const settings = useEditorSettings();
  return <div className="migration-sql">
    <CodeEditor key={documentId} documentId={documentId} documentIds={[documentId]} value={value} label={label} settings={settings}
      readOnly={readOnly} completion={noCompletion} onChange={onChange ?? (() => undefined)} onRun={() => undefined} onFormat={() => undefined}
      onCursor={() => undefined} language={dialect === 'tsql' ? 'mssql' : 'mysql'} />
  </div>;
}
