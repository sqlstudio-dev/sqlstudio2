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

import columnIcon from '../../assets/schema-icons/column.svg';
import folderIcon from '../../assets/schema-icons/folder.svg';
import foreignKeyIcon from '../../assets/schema-icons/foreign-key.svg';
import functionIcon from '../../assets/schema-icons/function.svg';
import indexIcon from '../../assets/schema-icons/index.svg';
import primaryKeyIcon from '../../assets/schema-icons/primary-key.svg';
import procedureIcon from '../../assets/schema-icons/procedure.svg';
import schemaIcon from '../../assets/schema-icons/schema.svg';
import tableIcon from '../../assets/schema-icons/table.svg';
import triggerIcon from '../../assets/schema-icons/trigger.svg';
import unknownIcon from '../../assets/schema-icons/unknown.svg';
import viewIcon from '../../assets/schema-icons/view.svg';

/** Every kind of row the schema explorer draws. */
export type SchemaIconKind =
  | 'schema' | 'collection' | 'table' | 'view' | 'procedure' | 'function'
  | 'column' | 'primary-key-column' | 'index' | 'primary-key' | 'foreign-key' | 'trigger';

/** Icon per node kind; anything unknown (for example a future node type) gets the fallback. */
export const schemaIcons: Record<SchemaIconKind, string> = {
  schema: schemaIcon, collection: folderIcon, table: tableIcon, view: viewIcon, procedure: procedureIcon, function: functionIcon,
  column: columnIcon, 'primary-key-column': primaryKeyIcon, index: indexIcon, 'primary-key': primaryKeyIcon,
  'foreign-key': foreignKeyIcon, trigger: triggerIcon,
};
export const iconFor = (kind: string): string => (schemaIcons as Record<string, string>)[kind] ?? unknownIcon;
export { unknownIcon };

/** A 16×16 SVG icon; decorative, since every row names its kind in its accessible label. */
export function SchemaIcon({ kind }: { kind: string }) {
  return <img className="schema-icon" src={iconFor(kind)} width={16} height={16} alt="" aria-hidden="true" draggable={false} data-icon={kind} />;
}
