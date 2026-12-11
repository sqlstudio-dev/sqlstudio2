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

import type { ReactNode } from 'react';
import { ConnectionsProvider } from './context/ConnectionsContext';
import { WorkspacesProvider } from './context/WorkspacesContext';
import { MigrationProvider } from './migration/MigrationContext';
import { ModelingProvider } from './modeling/ModelingContext';

/** Shared connections first; every tool's workspace builds on them. Modeling needs no connection and sits beside them; Migration uses the connections. */
export function AppProviders({ children }: { children: ReactNode }) {
  return <ConnectionsProvider><WorkspacesProvider><ModelingProvider><MigrationProvider>{children}</MigrationProvider></ModelingProvider></WorkspacesProvider></ConnectionsProvider>;
}
