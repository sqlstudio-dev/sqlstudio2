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

import type { ConnectionProfile } from './sql';

/** The tools a saved connection can be opened in. */
export type WorkspaceTool = 'console' | 'sql-editor';
export const workspaceTools = ['console', 'sql-editor'] as const satisfies readonly WorkspaceTool[];

/** Stable identity of an open workspace tab; never reused. */
export type WorkspaceId = string & { readonly __brand: 'WorkspaceId' };
export const newWorkspaceId = (): WorkspaceId => crypto.randomUUID() as WorkspaceId;

/**
 * An open tab: which tool, on which saved connection. The profile is a snapshot taken when the tab opened, so the tab
 * keeps working if the saved profile is removed. Passwords are never part of it.
 */
export interface WorkspaceTab {
  id: WorkspaceId;
  tool: WorkspaceTool;
  connectionId: string;
  connection: ConnectionProfile;
  /** The saved profile was deleted while this tab was open; the open session keeps working. */
  profileRemoved: boolean;
}

export const toolLabels: Record<WorkspaceTool, string> = { console: 'Endless Console', 'sql-editor': 'SQL Editor' };
const tabPrefixes: Record<WorkspaceTool, string> = { console: 'Console', 'sql-editor': 'SQL' };

/** Tab labels such as "SQL: test"; later tabs with the same label get a number, "SQL: test (2)". */
export function tabLabels(tabs: readonly WorkspaceTab[]): Map<WorkspaceId, string> {
  const seen = new Map<string, number>();
  const labels = new Map<WorkspaceId, string>();
  for (const tab of tabs) {
    const base = `${tabPrefixes[tab.tool]}: ${tab.connection.name}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    labels.set(tab.id, count === 1 ? base : `${base} (${count})`);
  }
  return labels;
}
