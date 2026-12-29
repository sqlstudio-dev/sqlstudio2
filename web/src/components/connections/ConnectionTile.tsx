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

import { Trash2 } from 'lucide-react';
import type { MouseEvent } from 'react';
import type { ConnectionProfile, ConnectorPlugin } from '../../models/sql';
import { connectionEndpoint } from '../../models/connectionFields';
import { McpBadge, isShared } from './McpBadge';
import { Watermark } from './Watermark';

interface ConnectionTileProps {
  connection: ConnectionProfile;
  plugin?: ConnectorPlugin;
  /** Every click, with the platform's click count in `detail`; 0 for Enter and Space. */
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
  onRemove: () => void;
  menuOpen?: boolean;
}

const lastUsed = (seconds: number | null) => seconds ? new Date(seconds * 1000).toLocaleDateString() : 'never';

export function ConnectionTile({ connection, plugin, onOpen, onRemove, menuOpen = false }: ConnectionTileProps) {
  const version = typeof connection.options.serverVersion === 'string' ? connection.options.serverVersion : '';
  return <article className={`connection-tile${plugin && !plugin.available ? ' unavailable' : ''}`}>
    <button type="button" className="tile-open" onClick={onOpen}
      // A click on the tile leaves its open menu, so it must not take the focus from it either.
      onMouseDown={(event) => { if (menuOpen) event.preventDefault(); }} aria-haspopup="menu" aria-expanded={menuOpen} aria-label={`Open ${connection.name}`} aria-description={isShared(connection) ? 'Shared with AI agents' : undefined} title={plugin?.unavailableReason ?? `Open ${connection.name}`}>
      <Watermark kind={plugin?.watermark ?? connection.type} />
      <header><strong>{connection.name}</strong>{connection.default && <em>default</em>}{isShared(connection) && <McpBadge />}</header>
      <span className="tile-endpoint">{connection.username ? `${connection.username}@` : ''}{connectionEndpoint(connection)}</span>
      <span className="tile-detail">{connection.port > 0 ? connection.database || 'no default schema' : ''}{version && ` · v${version}`}</span>
      <footer><span>{plugin?.name ?? connection.type}</span><span>last used {lastUsed(connection.lastConnected)}</span></footer>
    </button>
    <button type="button" className="tile-remove" aria-label={`Remove ${connection.name}`} title="Remove connection"
      // After a removal the next tile moves under the pointer; a double click must not remove that one too.
      onClick={(event) => { if (event.detail < 2) onRemove(); }}><Trash2 size={13} /></button>
  </article>;
}
