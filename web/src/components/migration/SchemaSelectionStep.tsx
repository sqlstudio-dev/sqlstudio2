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

import { useMemo, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { NamespaceStrategy } from '../../models/migration';
import type { MigrationActor } from '../../migration/migrationMachine';
import { mappingIssues, namespaceStrategyApplies, targetNamespace } from '../../migration/project';

const STRATEGIES: { id: NamespaceStrategy; label: string; example: (catalog: string) => string }[] = [
  { id: 'schema', label: 'Keep the schema name', example: () => 'dbo → dbo' },
  { id: 'catalog-schema', label: 'Database and schema name', example: (catalog) => `dbo → ${catalog}_dbo` },
  { id: 'catalog', label: 'Database name (one schema only)', example: (catalog) => `dbo → ${catalog}` },
];

/** Choose the source schemas and the target namespace each one becomes; collisions are shown per schema. */
export function SchemaSelectionStep({ actor }: { actor: MigrationActor }) {
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const [filter, setFilter] = useState('');
  const [showSystem, setShowSystem] = useState(false);
  const issues = useMemo(() => mappingIssues(document), [document]);
  const listing = document.schemaList?.result;
  if (!listing) return <p className="migration-notice">Fetch the schema lists first (step 04).</p>;
  const system = new Set(listing.source.schemas.filter((schema) => schema.system).map((schema) => schema.name));
  const needle = filter.trim().toLowerCase();
  const visible = document.schemaMappings.filter((mapping) => (showSystem || !system.has(mapping.source) || mapping.selected)
    && (!needle || mapping.source.toLowerCase().includes(needle) || mapping.target.toLowerCase().includes(needle)));
  const catalog = listing.source.catalog ?? '';
  const selectedCount = document.schemaMappings.filter((mapping) => mapping.selected).length;
  const general = issues.filter((issue) => issue.source === null);

  return <div className="migration-selection">
    {namespaceStrategyApplies(document) && <fieldset className="migration-strategy">
      <legend>SQL Server schemas in database <code>{catalog}</code> become MySQL databases named:</legend>
      {STRATEGIES.map((strategy) => <label key={strategy.id}>
        <input type="radio" name="namespace-strategy" checked={document.namespaceStrategy === strategy.id}
          onChange={() => actor.send({ type: 'SET_NAMESPACE_STRATEGY', strategy: strategy.id })} />
        {strategy.label} <span className="migration-muted">({strategy.example(catalog)})</span>
      </label>)}
    </fieldset>}
    {document.target?.probe?.dialect === 'tsql' && <p className="migration-muted">MySQL databases become schemas in the target database{' '}
      <code>{String(document.target.probe.identity.database ?? '')}</code>.</p>}
    <div className="migration-toolbar">
      <input type="search" placeholder="Filter schemas" aria-label="Filter schemas" value={filter} onChange={(event) => setFilter(event.target.value)} />
      <label className="migration-inline"><input type="checkbox" checked={showSystem} onChange={(event) => setShowSystem(event.target.checked)} /> Show server schemas</label>
      <button type="button" className="secondary-button" onClick={() => actor.send({ type: 'SELECT_SCHEMAS', sources: visible.map((mapping) => mapping.source), selected: true })}>Select shown</button>
      <button type="button" className="secondary-button" onClick={() => actor.send({ type: 'SELECT_SCHEMAS', sources: visible.map((mapping) => mapping.source), selected: false })}>Clear shown</button>
      <span className="migration-muted" role="status">{selectedCount} of {document.schemaMappings.length} selected</span>
    </div>
    <table className="migration-table migration-mapping">
      <thead><tr><th scope="col"><span className="sr-only">Migrate</span></th><th scope="col">Source schema</th><th scope="col">Target {document.target?.probe?.dialect === 'tsql' ? 'schema' : 'database'}</th>
        <th scope="col">Checks</th></tr></thead>
      <tbody>{visible.map((mapping) => {
        const rowIssues = issues.filter((issue) => issue.source === mapping.source);
        return <tr key={mapping.source} className={mapping.selected ? 'selected' : ''}>
          <td><input type="checkbox" aria-label={`Migrate ${mapping.source}`} checked={mapping.selected}
            onChange={(event) => actor.send({ type: 'SELECT_SCHEMAS', sources: [mapping.source], selected: event.target.checked })} /></td>
          <th scope="row">{catalog ? `${catalog}.` : ''}{mapping.source}{system.has(mapping.source) && <span className="migration-badge">server</span>}</th>
          <td>
            <div className="migration-target-name">
              <input aria-label={`Target name for ${mapping.source}`} value={mapping.target} disabled={!mapping.selected} maxLength={256}
                aria-invalid={rowIssues.some((issue) => issue.severity === 'error') || undefined}
                onChange={(event) => actor.send({ type: 'RENAME_TARGET', source: mapping.source, target: event.target.value })} />
              {mapping.targetEdited && <button type="button" className="icon-button" aria-label={`Reset the target name of ${mapping.source}`}
                title="Use the default name" onClick={() => actor.send({ type: 'RESET_TARGET', source: mapping.source })}><RotateCcw size={12} /></button>}
            </div>
            {mapping.selected && <span className="migration-muted">{targetNamespace(mapping.target, document)}</span>}
          </td>
          <td>{mapping.selected && rowIssues.map((issue) => <p key={issue.message} className={issue.severity === 'error' ? 'migration-error-text' : 'migration-warning-text'}>
            {issue.message}</p>)}</td>
        </tr>;
      })}</tbody>
    </table>
    {!visible.length && <p className="migration-muted">No schema matches.</p>}
    {general.map((issue) => <p key={issue.message} className="migration-notice">{issue.message}</p>)}
  </div>;
}
