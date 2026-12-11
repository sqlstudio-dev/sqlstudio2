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

import { useSelector } from '@xstate/react';
import type { MigrationMode } from '../../models/migration';
import type { MigrationActor } from '../../migration/migrationMachine';
import { MODE_DESCRIPTIONS, MODE_LABELS } from '../../migration/steps';

const MODES = Object.keys(MODE_LABELS) as MigrationMode[];

/** What the wizard does and what it needs. Choosing the mode is the only input; nothing touches a database here. */
export function OverviewStep({ actor }: { actor: MigrationActor }) {
  const mode = useSelector(actor, (snapshot) => snapshot.context.document.mode);
  return <div className="migration-overview">
    <p>The wizard copies schemas, objects and data between database servers. It supports <strong>MySQL → MySQL</strong>,{' '}
      <strong>SQL Server → SQL Server</strong>, <strong>SQL Server → MySQL</strong> and <strong>MySQL → SQL Server</strong>, using the
      installed connector plugins. MariaDB servers use the MySQL connector.</p>

    <fieldset className="migration-modes">
      <legend>What should the migration do?</legend>
      {MODES.map((item) => <label key={item} className={`migration-mode${item === mode ? ' selected' : ''}`}>
        <input type="radio" name="migration-mode" value={item} checked={item === mode} onChange={() => actor.send({ type: 'SET_MODE', mode: item })} />
        <span><strong>{MODE_LABELS[item]}</strong><span>{MODE_DESCRIPTIONS[item]}</span></span>
      </label>)}
    </fieldset>

    <h3>Before you start</h3>
    <ul className="migration-prerequisites">
      <li><strong>Connections.</strong> Both servers need a saved connection. The wizard asks for each password when it connects and never saves it.</li>
      <li><strong>Privileges.</strong> The source login must be able to read the catalog and the table data (and view and routine definitions, if
        you migrate them). The target login must be able to create schemas, tables and keys, and insert rows. The wizard checks both logins and
        shows what it found.</li>
      <li><strong>The source is read-only.</strong> The wizard only runs catalog and SELECT queries on the source, and refuses a target that is the
        same database namespace as a source schema.</li>
      <li><strong>Backups.</strong> Take a backup of the target first. Existing target objects are never dropped, replaced or truncated unless you
        explicitly choose and confirm it, and DDL on MySQL commits implicitly, so a partly applied migration cannot be rolled back.</li>
      <li><strong>Compatibility.</strong> Data types are mapped per dialect, and conversions that can lose data are flagged for review. Views,
        routines and triggers are not semantically equivalent between MySQL and SQL Server; they need review before they are created.</li>
      <li><strong>Large values.</strong> MySQL's <code>max_allowed_packet</code> on the target must fit the largest value to be copied (BLOB and
        long text columns in particular).</li>
    </ul>
    <p className="migration-muted">Nothing is written to any database until you review the generated SQL and explicitly approve its execution.</p>
  </div>;
}
