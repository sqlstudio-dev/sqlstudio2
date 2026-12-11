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

import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { Database, FolderOpen, MoreHorizontal, Plus, Upload } from 'lucide-react';
import { withViewports } from '../../modeling/viewports';
import { modelsApi } from '../../api/modelsApi';
import type { ModelDocument, ModelingHomeData, ModelSummary } from '../../models/modeling';
import { useModeling } from '../../modeling/ModelingContext';
import { ContextMenu } from '../ui/ContextMenu';
import { Modal } from '../ui/Modal';
import { ModelFileIcon } from './ModelingIcon';
import { ReverseEngineerDialog } from './ReverseEngineerDialog';

type CardAction = 'open' | 'rename' | 'duplicate' | 'export' | 'reveal' | 'forget' | 'delete';
const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

/** Saves `document` through the browser's download, as `<name>.sqlmodel`. */
export function downloadModel(document: ModelDocument) {
  const blob = new Blob([JSON.stringify(withViewports(document), null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = window.document.createElement('a');
  link.href = url;
  link.download = `${document.model.name.replace(/[<>:"/\\|?*]/g, '_') || 'model'}.sqlmodel`;
  link.click();
  URL.revokeObjectURL(url);
}

const formatDate = (value?: string) => value ? new Date(value).toLocaleString() : '—';

/**
 * The Modeling home: new, open and imported models, and recently used ones as cards. Works without any connection.
 * Removing a card from the recents never deletes its file; deleting a file asks first.
 */
export function ModelingHome() {
  const { actions } = useModeling();
  const [home, setHome] = useState<ModelingHomeData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'new' | 'open' | 'reverse' | { rename: ModelSummary } | { remove: ModelSummary } | null>(null);
  const [menu, setMenu] = useState<{ card: ModelSummary; x: number; y: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    try { setHome(await modelsApi.home()); setError(null); }
    catch (failure) { setError(message(failure, 'The models could not be listed.')); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);

  const run = async (work: () => Promise<unknown>, done?: string) => {
    setError(null);
    try { await work(); if (done) setNotice(done); }
    catch (failure) { setError(message(failure, 'The operation failed.')); }
    await reload();
  };
  const perform = (card: ModelSummary, action: CardAction) => {
    switch (action) {
      case 'open': void actions.open(card.path).then((failure) => { if (failure) setError(failure); }); break;
      case 'rename': setDialog({ rename: card }); break;
      case 'duplicate': void run(() => modelsApi.duplicate(card.path), `Duplicated ${card.name}.`); break;
      case 'export': void run(async () => downloadModel((await modelsApi.read(card.path)).document)); break;
      case 'reveal': void run(() => modelsApi.reveal(card.path)); break;
      case 'forget': void run(() => modelsApi.forget(card.path), `${card.name} was removed from the recent models; its file is unchanged.`); break;
      case 'delete': setDialog({ remove: card }); break;
    }
  };
  const importFile = async (file: File) => {
    let data: unknown;
    try { data = JSON.parse(await file.text()); }
    catch { setError(`${file.name} is not a model file.`); return; }
    await run(async () => actions.show(await modelsApi.importDocument(data)), `Imported ${file.name}.`);
  };

  return <div className="connections-home modeling-home">
    <header className="connections-header">
      <div><h1>Models</h1><p>Offline database models. No connection is needed{home ? ` · ${home.directory}` : ''}.</p></div>
      <div className="toolbar-actions">
        <button type="button" className="run-button" onClick={() => setDialog('new')} disabled={!home?.engines.length}><Plus size={13} /> New Model</button>
        <button type="button" className="secondary-button" onClick={() => setDialog('open')}><FolderOpen size={13} /> Open Model</button>
        <button type="button" className="secondary-button" onClick={() => fileInput.current?.click()}><Upload size={13} /> Import</button>
        <button type="button" className="secondary-button" disabled={!home?.engines.length} onClick={() => setDialog('reverse')}><Database size={13} /> Reverse Engineer</button>
        <input ref={fileInput} type="file" accept=".sqlmodel,application/json" hidden aria-label="Import a model file"
          onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void importFile(file); }} />
      </div>
    </header>
    {error && <div className="home-notice error" role="alert">{error}</div>}
    {notice && !error && <div className="home-notice" role="status">{notice}</div>}
    {home && !home.engines.length && <div className="home-notice error" role="alert">No installed plugin can model databases, so new models cannot be created.</div>}
    <div className="connections-scroll">
      <section className="engine-group" aria-label="Recent models">
        <h2>Recent models</h2>
        {!home ? <p className="connections-loading" role="status">Loading models…</p>
          : !home.recents.length ? <div className="home-empty"><strong>No models yet</strong><span>Create a model, open a .sqlmodel file or import one.</span></div>
          : <div className="tile-grid model-grid">{home.recents.map((card) => <ModelCard key={card.path} card={card} onOpen={() => perform(card, 'open')}
            onMenu={(event) => { event.preventDefault(); const box = event.currentTarget.getBoundingClientRect(); setMenu({ card, x: box.left, y: box.bottom }); }} />)}</div>}
      </section>
    </div>
    {menu && <ContextMenu label={`${menu.card.name} actions`} x={menu.x} y={menu.y}
      items={[
        { id: 'open', label: 'Open', disabled: menu.card.error?.message },
        { id: 'rename', label: 'Rename…', disabled: menu.card.error?.message },
        { id: 'duplicate', label: 'Duplicate', disabled: menu.card.error?.message },
        { id: 'export', label: 'Export…', disabled: menu.card.error?.message },
        { id: 'reveal', label: 'Reveal in File Manager', disabled: menu.card.error?.reason === 'missing' ? 'The file no longer exists.' : undefined },
        { id: 'forget', label: 'Remove from Recents', separatorBefore: true },
        { id: 'delete', label: 'Delete File…', disabled: menu.card.error?.reason === 'missing' ? 'The file no longer exists.' : undefined },
      ]}
      onChoose={(action: CardAction) => { const { card } = menu; setMenu(null); perform(card, action); }} onClose={() => setMenu(null)} />}
    {dialog === 'new' && home && <NewModelDialog home={home} onClose={() => setDialog(null)} onCreated={() => { setDialog(null); void reload(); }} />}
    {dialog === 'open' && <OpenModelDialog onClose={() => setDialog(null)} onOpened={() => { setDialog(null); void reload(); }} />}
    {dialog === 'reverse' && home && <ReverseEngineerDialog engines={home.engines} onClose={() => setDialog(null)}
      onOpen={(model) => { setDialog(null); actions.show(model); void reload(); }} />}
    {dialog && typeof dialog === 'object' && 'rename' in dialog && <RenameModelDialog card={dialog.rename} onClose={() => setDialog(null)}
      onRenamed={(from, to) => { actions.fileMoved(from, to); setDialog(null); void reload(); }} />}
    {dialog && typeof dialog === 'object' && 'remove' in dialog && <Modal title={`Delete ${dialog.remove.name}?`} onClose={() => setDialog(null)}
      description={`The file ${dialog.remove.path} is deleted from disk. This cannot be undone.`}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setDialog(null)}>Cancel</button>
        <button type="button" className="run-button danger-button" onClick={() => { const card = dialog.remove; setDialog(null); void run(() => modelsApi.remove(card.path), `Deleted ${card.name}.`); }}>
          Delete file</button>
      </div>
    </Modal>}
  </div>;
}

function ModelCard({ card, onOpen, onMenu }: { card: ModelSummary; onOpen: () => void; onMenu: (event: MouseEvent<HTMLButtonElement>) => void }) {
  return <article className={`model-card${card.error ? ' unavailable' : ''}`} aria-label={card.name}>
    <button type="button" className="model-card-open" onClick={onOpen} disabled={Boolean(card.error)} title={card.error?.message ?? `Open ${card.name}`}>
      <span className="model-card-title"><ModelFileIcon size={16} /> <strong>{card.name}</strong></span>
      {card.error ? <span className="model-card-error">{card.error.message}</span> : <>
        <span className="model-card-engine">{card.engine} · {card.engineVersion}</span>
        <span className="model-card-counts">{card.schemaCount} schema{card.schemaCount === 1 ? '' : 's'} · {card.tableCount} table{card.tableCount === 1 ? '' : 's'} · {card.diagramCount} diagram{card.diagramCount === 1 ? '' : 's'}</span>
        <span className="model-card-date">Modified {formatDate(card.modifiedAt)}</span>
      </>}
      <span className="model-card-path" title={card.path}>{card.path}</span>
    </button>
    <button type="button" className="icon-button model-card-more" aria-label={`More actions for ${card.name}`} aria-haspopup="menu" onClick={onMenu}><MoreHorizontal size={15} /></button>
  </article>;
}

function NewModelDialog({ home, onClose, onCreated }: { home: ModelingHomeData; onClose: () => void; onCreated: () => void }) {
  const { actions } = useModeling();
  const [form, setForm] = useState({ name: '', description: '', author: '', engine: home.engines[0].id, engineVersion: home.engines[0].versions[0]?.id ?? '',
    defaultSchema: '', directory: home.directory });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const engine = home.engines.find((item) => item.id === form.engine) ?? home.engines[0];
  const set = (patch: Partial<typeof form>) => setForm((current) => ({ ...current, ...patch }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const failure = await actions.create({ ...form, name: form.name.trim(), defaultSchema: form.defaultSchema.trim() || form.name.trim(), directory: form.directory.trim() || null });
    setBusy(false);
    if (failure) setError(failure); else onCreated();
  };
  return <Modal title="New Model" description="A model is saved as a .sqlmodel file; it targets an engine version without needing a connection." onClose={onClose}>
    <form className="model-form" onSubmit={(event) => void submit(event)}>
      <label>Name<input value={form.name} required maxLength={200} onChange={(event) => set({ name: event.target.value })} /></label>
      <label>Description<textarea rows={2} value={form.description} onChange={(event) => set({ description: event.target.value })} /></label>
      <label>Author<input value={form.author} maxLength={200} onChange={(event) => set({ author: event.target.value })} /></label>
      <div className="form-row">
        <label>Target engine<select value={form.engine} onChange={(event) => {
          const next = home.engines.find((item) => item.id === event.target.value)!;
          set({ engine: next.id, engineVersion: next.versions[0]?.id ?? '' });
        }}>{home.engines.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label>Version<select value={form.engineVersion} onChange={(event) => set({ engineVersion: event.target.value })}>
          {engine.versions.map((version) => <option key={version.id} value={version.id}>{version.label}</option>)}</select></label>
      </div>
      <label>Default schema<input value={form.defaultSchema} placeholder={form.name || 'same as the name'} maxLength={512}
        onChange={(event) => set({ defaultSchema: event.target.value })} /></label>
      <label>Folder<input value={form.directory} spellCheck={false} onChange={(event) => set({ directory: event.target.value })} />
        <small className="field-hint">The file is named after the model. Type a full folder path to save it elsewhere.</small></label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button" disabled={busy || !form.name.trim() || !form.engineVersion}>Create model</button>
      </div>
    </form>
  </Modal>;
}

function OpenModelDialog({ onClose, onOpened }: { onClose: () => void; onOpened: () => void }) {
  const { actions } = useModeling();
  const [files, setFiles] = useState<ModelSummary[] | null>(null);
  const [path, setPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    modelsApi.files().then((found) => { if (active) setFiles(found); }, (failure: unknown) => { if (active) { setFiles([]); setError(message(failure, 'The models folder could not be read.')); } });
    return () => { active = false; };
  }, []);
  const open = async (target: string) => {
    const failure = await actions.open(target);
    if (failure) setError(failure); else onOpened();
  };
  return <Modal title="Open Model" description="Choose a model from the models folder, or type the full path of a .sqlmodel file." onClose={onClose}>
    {files === null ? <p role="status">Reading the models folder…</p> : files.length ? <ul className="model-file-list" aria-label="Models in the models folder">
      {files.map((file) => <li key={file.path}><button type="button" className="secondary-button" disabled={Boolean(file.error)} title={file.error?.message ?? file.path}
        onClick={() => void open(file.path)}><ModelFileIcon /> {file.name}{file.error ? ` — ${file.error.message}` : ''}</button></li>)}
    </ul> : <p className="field-hint">The models folder has no models.</p>}
    <form className="model-form" onSubmit={(event) => { event.preventDefault(); void open(path.trim()); }}>
      <label>File path<input value={path} spellCheck={false} placeholder="C:\\Models\\shop.sqlmodel" onChange={(event) => setPath(event.target.value)} /></label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button" disabled={!path.trim()}>Open</button>
      </div>
    </form>
  </Modal>;
}

function RenameModelDialog({ card, onClose, onRenamed }: { card: ModelSummary; onClose: () => void; onRenamed: (from: string, to: string) => void }) {
  const [name, setName] = useState(card.name);
  const [renameFile, setRenameFile] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try { const renamed = await modelsApi.rename(card.path, name.trim(), renameFile); onRenamed(card.path, renamed.path); }
    catch (failure) { setError(message(failure, 'The model could not be renamed.')); }
  };
  return <Modal title={`Rename ${card.name}`} onClose={onClose}>
    <form className="model-form" onSubmit={(event) => void submit(event)}>
      <label>Name<input value={name} required maxLength={200} onChange={(event) => setName(event.target.value)} /></label>
      <label className="designer-flag"><input type="checkbox" checked={renameFile} onChange={(event) => setRenameFile(event.target.checked)} /> Rename the file too</label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button" disabled={!name.trim() || name.trim() === card.name}>Rename</button>
      </div>
    </form>
  </Modal>;
}
