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

import { SqlWorkspaceContext } from '../../context/WorkspacesContext';
import { useSessionWorkspace } from '../../hooks/useWorkspaces';
import type { WorkspaceTab } from '../../models/workspace';
import type { SqlWorkspaceSession } from '../../workspaces/SqlWorkspaceSession';
import { SqlConsole } from '../sql-console/SqlConsole';
import { lazy, Suspense } from 'react';
import { LoadingProgress } from '../ui/LoadingProgress';

// The SQL Editor brings CodeMirror; it is loaded when a SQL Editor tab is first shown, not with the app.
const SqlEditorWorkspace = lazy(() => import('../sql-editor/SqlEditorWorkspace').then((module) => ({ default: module.SqlEditorWorkspace })));
const KeyspaceWorkspace = lazy(() => import('../keyspace/KeyspaceWorkspace').then((module) => ({ default: module.KeyspaceWorkspace })));

/** The shown tab's tool, bound to that tab's own session. */
export function WorkspaceView({ tab, session, labelledBy }: { tab: WorkspaceTab; session: SqlWorkspaceSession; labelledBy: string }) {
  const workspace = useSessionWorkspace(session, tab.profileRemoved);
  return <div className="workspace-panel" role="tabpanel" id={`panel-${tab.id}`} aria-labelledby={labelledBy}>
    <SqlWorkspaceContext.Provider value={workspace}>{tab.tool === 'console' ? <SqlConsole />
      : tab.tool === 'keyspace' ? <Suspense fallback={<LoadingProgress label="Loading Key Browser" />}><KeyspaceWorkspace /></Suspense>
      : <Suspense fallback={<LoadingProgress label="Loading SQL Editor" />}><SqlEditorWorkspace /></Suspense>}</SqlWorkspaceContext.Provider>
  </div>;
}
