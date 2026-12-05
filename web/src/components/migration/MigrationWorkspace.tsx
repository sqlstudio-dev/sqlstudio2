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

import { useCallback, useEffect, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { ArrowRightLeft, History, MoreHorizontal, Pencil, Plus, X } from 'lucide-react';
import { useSelector } from '@xstate/react';
import { migrationsApi } from '../../api/migrationsApi';
import type { ExecutionHistoryRecord, MigrationHomeData, MigrationProjectSummary } from '../../models/migration';
import { useMigration } from '../../migration/MigrationContext';
import type { MigrationActor } from '../../migration/migrationMachine';
import { MODE_LABELS, stepInfo } from '../../migration/steps';
import { ContextMenu } from '../ui/ContextMenu';
import { Modal } from '../ui/Modal';
import { CloseProjectDialog, MigrationProjectView, needsCloseConfirmation } from './MigrationProjectView';

type ProjectAction = 'open' | 'rename' | 'duplicate' | 'delete';
const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;
const formatDate = (value?: string | null) => value ? new Date(value).toLocaleString() : '—';

/** The Migration activity: projects and history in a sidebar, one workspace tab per open project. */
export function MigrationWorkspace() {
  const migration = useMigration();
  const { tabs } = migration;
  const keys = tabs.ids;
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const index = keys.indexOf(id);
    const next = event.key === 'ArrowRight' ? keys[(index + 1) % keys.length] : event.key === 'ArrowLeft' ? keys[(index - 1 + keys.length) % keys.length]
      : event.key === 'Home' ? keys[0] : event.key === 'End' ? keys.at(-1) : undefined;
    if (!next) return;
    event.preventDefault();
    migration.activate(next);
    window.document.getElementById(`migration-tab-${next}`)?.focus();
  };
  const active = tabs.activeId ? migration.actor(tabs.activeId) : undefined;
  const [closing, setClosing] = useState<string | null>(null);
  const requestClose = (id: string) => {
    const actor = migration.actor(id);
    if (actor && needsCloseConfirmation(actor)) setClosing(id); else migration.close(id);
  };
  const closingActor = closing ? migration.actor(closing) : undefined;

  return <div className="migration-workspace">
    <MigrationSidebar />
    <div className="migration-main">
      {keys.length > 0 && <div className="editor-tabs" role="tablist" aria-label="Open migration projects">
        {keys.map((id) => { const actor = migration.actor(id); return actor && <ProjectTab key={id} id={id} actor={actor} selected={id === tabs.activeId}
          onSelect={() => migration.activate(id)} onClose={() => requestClose(id)} onKeyDown={(event) => onKeyDown(event, id)} />; })}
      </div>}
      {active && tabs.activeId
        ? <div className="workspace-panel" role="tabpanel" id="migration-panel" aria-labelledby={`migration-tab-${tabs.activeId}`}>
          <MigrationProjectView key={tabs.activeId} actor={active} onClose={() => requestClose(tabs.activeId!)} />
        </div>
        : <MigrationEmpty />}
    </div>
    {closing && closingActor && <CloseProjectDialog actor={closingActor} onCancel={() => setClosing(null)}
      onClose={() => { setClosing(null); migration.close(closing); }} />}
  </div>;
}

function ProjectTab({ id, actor, selected, onSelect, onClose, onKeyDown }: {
  id: string; actor: MigrationActor; selected: boolean; onSelect: () => void; onClose: () => void; onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const name = useSelector(actor, (snapshot) => snapshot.context.document.project.name);
  const dirty = useSelector(actor, (snapshot) => snapshot.context.edits !== snapshot.context.savedEdits);
  return <div className="editor-tab" role="presentation">
    <button type="button" role="tab" id={`migration-tab-${id}`} className="editor-tab-open" aria-selected={selected} tabIndex={selected ? 0 : -1}
      aria-controls="migration-panel" onClick={onSelect} onKeyDown={onKeyDown}>
      <ArrowRightLeft size={13} /> {name}
      {dirty && <span className="unsaved-marker" aria-label="unsaved changes" title="Unsaved changes">•</span>}
    </button>
    <button type="button" className="editor-tab-close" aria-label={`Close ${name}`} tabIndex={-1} onClick={onClose}><X size={12} /></button>
  </div>;
}

function MigrationEmpty() {
  return <div className="migration-empty">
    <ArrowRightLeft size={30} aria-hidden="true" />
    <h1>Database Migration</h1>
    <p>Copy schemas and data between MySQL and SQL Server servers, in either direction, or export the target SQL as a script.</p>
    <p>Create a project or open one from the list. Projects keep their configuration and progress; passwords are never saved.</p>
  </div>;
}

function MigrationSidebar() {
  const migration = useMigration();
  const [home, setHome] = useState<MigrationHomeData | null>(null);
  const [history, setHistory] = useState<ExecutionHistoryRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'new' | { rename: MigrationProjectSummary } | { remove: MigrationProjectSummary } | null>(null);
  const [menu, setMenu] = useState<{ card: MigrationProjectSummary; x: number; y: number } | null>(null);
  const [filter, setFilter] = useState('');

  const reload = useCallback(async () => {
    try {
      const [loaded, records] = await Promise.all([migrationsApi.home(), migrationsApi.history()]);
      setHome(loaded); setHistory(records); setError(null);
    } catch (failure) { setError(message(failure, 'The migration projects could not be listed.')); }
  }, []);
  useEffect(() => { void reload(); }, [reload, migration.listVersion]);

  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try { await work(); } catch (failure) { setError(message(failure, 'The operation failed.')); }
    migration.refreshList();
  };
  const perform = (card: MigrationProjectSummary, action: ProjectAction) => {
    switch (action) {
      case 'open': void migration.open(card.id).then((failure) => { if (failure) setError(failure); }); break;
      case 'rename': setDialog({ rename: card }); break;
      case 'duplicate': void run(() => migrationsApi.duplicate(card.id)); break;
      case 'delete': setDialog({ remove: card }); break;
    }
  };
  const projects = (home?.projects ?? []).filter((card) => card.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const recent = projects.filter((card) => card.openedAt).slice(0, 5);

  return <aside className="migration-sidebar" aria-label="Migration projects">
    <header className="migration-sidebar-header">
      <h2>Migration</h2>
      <button type="button" className="run-button" onClick={() => setDialog('new')}><Plus size={13} /> New Project</button>
    </header>
    <input type="search" className="migration-search" placeholder="Filter projects" aria-label="Filter projects" value={filter}
      onChange={(event) => setFilter(event.target.value)} />
    {error && <p className="field-error migration-sidebar-error" role="alert">{error}</p>}
    <div className="migration-sidebar-scroll">
      {!home ? <p className="connections-loading" role="status">Loading projects…</p> : <>
        {recent.length > 0 && !filter && <ProjectList title="Recent" cards={recent} onOpen={(card) => perform(card, 'open')} onMenu={setMenu} />}
        <ProjectList title="All projects" cards={projects} onOpen={(card) => perform(card, 'open')} onMenu={setMenu}
          empty={filter ? 'No project matches the filter.' : 'No migration projects yet.'} />
        <section className="migration-list" aria-labelledby="migration-history-title">
          <h3 id="migration-history-title"><History size={12} aria-hidden="true" /> Execution history</h3>
          {!history.length ? <p className="migration-list-empty">No migration has been executed yet. Target creation and data transfers are recorded here.</p>
            : <ul>{history.map((record) => <li key={`${record.projectId}-${record.id}`} className="migration-history-item">
              <strong>{record.projectName}</strong><span>{record.kind} · {record.status}</span><span>{formatDate(record.startedAt)}</span>
            </li>)}</ul>}
        </section>
      </>}
    </div>
    {home && <footer className="migration-sidebar-footer" title={home.directory}>{home.engines.map((engine) => engine.name).join(' · ') || 'No migration engines installed'}</footer>}
    {menu && <ContextMenu label={`${menu.card.name} actions`} x={menu.x} y={menu.y}
      items={[
        { id: 'open', label: 'Open', disabled: menu.card.error?.message },
        { id: 'rename', label: 'Rename…', disabled: menu.card.error?.message },
        { id: 'duplicate', label: 'Duplicate', disabled: menu.card.error?.message },
        { id: 'delete', label: 'Delete…', separatorBefore: true },
      ]}
      onChoose={(action: ProjectAction) => { const { card } = menu; setMenu(null); perform(card, action); }} onClose={() => setMenu(null)} />}
    {dialog === 'new' && <NameDialog title="New migration project" label="Project name" initial="" submitLabel="Create"
      onClose={() => setDialog(null)} onSubmit={async (name) => { const failure = await migration.create(name); if (!failure) setDialog(null); return failure; }} />}
    {dialog && typeof dialog === 'object' && 'rename' in dialog && <NameDialog title={`Rename ${dialog.rename.name}`} label="Project name"
      initial={dialog.rename.name} submitLabel="Rename" onClose={() => setDialog(null)} onSubmit={async (name) => {
        try {
          const renamed = await migrationsApi.rename(dialog.rename.id, name) as { project: { revision: number } };
          migration.renamed(dialog.rename.id, name, renamed.project.revision);
          migration.refreshList(); setDialog(null); return null;
        } catch (failure) { return message(failure, 'The project could not be renamed.'); }
      }} />}
    {dialog && typeof dialog === 'object' && 'remove' in dialog && <Modal title={`Delete ${dialog.remove.name}?`} onClose={() => setDialog(null)}
      description="The project file and its execution history are deleted. Databases are not changed. This cannot be undone.">
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setDialog(null)}>Cancel</button>
        <button type="button" className="run-button danger-button" onClick={() => {
          const card = dialog.remove; setDialog(null); migration.close(card.id); void run(() => migrationsApi.remove(card.id));
        }}>Delete project</button>
      </div>
    </Modal>}
  </aside>;
}

function ProjectList({ title, cards, onOpen, onMenu, empty }: {
  title: string; cards: MigrationProjectSummary[]; onOpen: (card: MigrationProjectSummary) => void;
  onMenu: (menu: { card: MigrationProjectSummary; x: number; y: number }) => void; empty?: string;
}) {
  const openMenu = (event: MouseEvent<HTMLElement>, card: MigrationProjectSummary) => {
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    onMenu({ card, x: event.type === 'contextmenu' ? event.clientX : box.left, y: event.type === 'contextmenu' ? event.clientY : box.bottom });
  };
  return <section className="migration-list" aria-label={title}>
    <h3>{title}</h3>
    {!cards.length ? <p className="migration-list-empty">{empty}</p> : <ul>{cards.map((card) =>
      <li key={card.id} className={`migration-project${card.error ? ' unavailable' : ''}`} onContextMenu={(event) => openMenu(event, card)}>
        <button type="button" className="migration-project-open" disabled={Boolean(card.error)} onClick={() => onOpen(card)}
          title={card.error?.message ?? `Open ${card.name}`}>
          <strong>{card.name}</strong>
          {card.error ? <span className="field-error">{card.error.message}</span> : <>
            <span>{card.source?.name ?? 'No source'} → {card.target?.name ?? 'No target'}</span>
            <span>{card.mode ? MODE_LABELS[card.mode] : ''}{card.currentStep ? ` · ${stepInfo(card.currentStep).label}` : ''}</span>
            <span>Modified {formatDate(card.modifiedAt)}</span>
          </>}
        </button>
        <button type="button" className="icon-button" aria-label={`More actions for ${card.name}`} aria-haspopup="menu"
          onClick={(event) => openMenu(event, card)}><MoreHorizontal size={14} /></button>
      </li>)}</ul>}
  </section>;
}

function NameDialog({ title, label, initial, submitLabel, onSubmit, onClose }: {
  title: string; label: string; initial: string; submitLabel: string; onSubmit: (name: string) => Promise<string | null>; onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) { setError('Enter a name.'); return; }
    setBusy(true);
    const failure = await onSubmit(name.trim());
    setBusy(false);
    if (failure) setError(failure);
  };
  return <Modal title={title} onClose={onClose}>
    <form className="dialog-form" onSubmit={(event) => void submit(event)}>
      <label>{label}<input value={name} maxLength={200} onChange={(event) => setName(event.target.value)} aria-invalid={Boolean(error)} /></label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button" disabled={busy}>{submitLabel === 'Create' ? <Plus size={13} /> : <Pencil size={13} />} {submitLabel}</button>
      </div>
    </form>
  </Modal>;
}
