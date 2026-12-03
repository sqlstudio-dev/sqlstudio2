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

import type { ConnectionProfile, ConnectorPlugin } from '../../models/sql';
import { pluginFor } from '../../reducers/connectionsReducer';

export interface EngineGroup { key: string; label: string; plugin?: ConnectorPlugin; connections: ConnectionProfile[] }

/** Saved connections by database engine, as shown on the management page and in the sidebar tree. */
export function groupByEngine(connections: ConnectionProfile[], plugins: ConnectorPlugin[]): EngineGroup[] {
  const groups = new Map<string, EngineGroup>();
  for (const connection of connections) {
    const plugin = pluginFor(plugins, connection);
    const key = plugin?.id ?? connection.type;
    const group = groups.get(key) ?? { key, label: plugin?.name ?? connection.type.toUpperCase(), plugin, connections: [] };
    group.connections.push(connection);
    groups.set(key, group);
  }
  for (const group of groups.values()) group.connections.sort((a, b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name));
  return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label));
}
