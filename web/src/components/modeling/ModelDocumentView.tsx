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

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Download, Plus, Save, Star, Trash2 } from 'lucide-react';
import type { ModelEngine } from '../../models/modeling';
import { useModeling } from '../../modeling/ModelingContext';
import {
  addDiagram, addSchema, modelCounts, removeDiagram, removeSchema, renameDiagram, renameSchema, setDefaultSchema, updateInfo, type CommandResult,
} from '../../modeling/modelCommands';
import { isModelDirty, type ModelTab } from '../../modeling/modelingReducer';
import { Modal } from '../ui/Modal';
import { downloadModel } from './ModelingHome';

/**
 * One open model: its properties, schemas and diagrams, with Save (Ctrl/Cmd+S), Save As (Ctrl/Cmd+Shift+S) and Close.
 * Nothing here touches a database.
 */
export function ModelDocumentView({ tab, engines, onCloseRequest }: { tab: ModelTab; engines: ModelEngine[]; onCloseRequest: () => void }) {
  const { actions } = useModeling();
  const { document } = tab;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [savingAs, setSavingAs] = useState(false);
  const [busy, setBusy] = useState(false);
  const dirty = isModelDirty(tab);
  const engine = engines.find((item) => item.id === document.model.engine.plugin);
  const version = engine?.versions.find((item) => item.id === document.model.engine.version);
  const counts = modelCounts(document);

  const apply = (result: CommandResult) => {
    if ('error' in result) { setError(result.error); return false; }
    setError(null);
    actions.edit(tab.key, result.document);
    return true;
  };
  const save = async () => {
    setBusy(true);
    const failure = await actions.save(tab.key);
    setBusy(false);
    setError(failure);
    if (!failure) setNotice(`Saved ${tab.path}.`);
  };

  // Ctrl/Cmd+S saves and Ctrl/Cmd+Shift+S saves as, while this model is shown.
  const shortcuts = useRef({ save, saveAs: () => setSavingAs(true) });
  useEffect(() => { shortcuts.current = { save, saveAs: () => setSavingAs(true) }; });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      if (event.shiftKey) shortcuts.current.saveAs(); else void shortcuts.current.save();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return <main className="console-main model-document" aria-label={document.model.name}>
    <header className="console-toolbar"><div className="toolbar-left">
      <div className="connection-label"><strong>{document.model.name}</strong><span>{version?.label ?? document.model.engine.plugin} · offline model</span></div>
    </div><div className="toolbar-actions">
      <button type="button" className="run-button" disabled={busy} onClick={() => void save()} title="Save (Ctrl+S)"><Save size={13} /> Save</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => setSavingAs(true)} title="Save As (Ctrl+Shift+S)">Save As…</button>
      <button type="button" className="secondary-button" onClick={() => downloadModel(document)} title="Download this model, including unsaved changes"><Download size={13} /> Export</button>
      <button type="button" className="secondary-button" onClick={onCloseRequest}>Close</button>
    </div></header>
    <div className="designer-scroll console-scroll">
      {tab.recovery && <div className="designer-conflict" role="alert">
        <p>Unsaved changes from {new Date(tab.recovery.savedAt).toLocaleString()} were recovered. Restore them?</p>
        <button type="button" className="secondary-button" onClick={() => actions.resolveRecovery(tab.key, true)}>Restore</button>
        <button type="button" className="secondary-button" onClick={() => actions.resolveRecovery(tab.key, false)}>Discard</button>
      </div>}
      {error && <div className="home-notice error" role="alert">{error}</div>}
      {notice && !error && !dirty && <div className="home-notice" role="status">{notice}</div>}

      <section className="model-section" aria-label="Model">
        <h2 className="designer-section-title">Model</h2>
        <div className="model-properties">
          <label>Name<input value={document.model.name} maxLength={200} onChange={(event) => apply(updateInfo(document, { name: event.target.value }))} /></label>
          <label>Author<input value={document.model.author} maxLength={200} onChange={(event) => apply(updateInfo(document, { author: event.target.value }))} /></label>
          <label className="wide">Description<textarea rows={2} value={document.model.description} onChange={(event) => apply(updateInfo(document, { description: event.target.value }))} /></label>
          <div><span className="field-hint">Target</span><strong>{version?.label ?? `${document.model.engine.plugin} ${document.model.engine.version}`}</strong>
            {!engine && <span className="field-error"> No installed plugin can model this engine.</span>}</div>
          <div><span className="field-hint">Contents</span><strong>{counts.schemas} schemas · {counts.tables} tables · {counts.diagrams} diagrams</strong></div>
        </div>
      </section>

      <NamedList title="Schemas" items={document.schemas.map((schema) => ({ id: schema.id, name: schema.name, detail: `${schema.tables.length} tables`,
        isDefault: schema.name === document.model.defaultSchema }))}
        addLabel="Add schema" onAdd={(name) => apply(addSchema(document, crypto.randomUUID(), name))}
        onRename={(id, name) => apply(renameSchema(document, id, name))} onRemove={(id) => apply(removeSchema(document, id))}
        onDefault={(id) => apply(setDefaultSchema(document, id))} />
      <NamedList title="Diagrams" items={document.diagrams.map((diagram) => ({ id: diagram.id, name: diagram.name, detail: `${diagram.placements.length} placed objects` }))}
        addLabel="Add diagram" onAdd={(name) => apply(addDiagram(document, crypto.randomUUID(), name))}
        onRename={(id, name) => apply(renameDiagram(document, id, name))} onRemove={(id) => apply(removeDiagram(document, id))} />
    </div>
    <footer className="console-statusbar"><span>{dirty ? 'Unsaved changes' : 'Saved'}</span><span>{tab.path} · revision {tab.saved.model.revision}</span></footer>
    {savingAs && <SaveAsDialog path={tab.path} onClose={() => setSavingAs(false)} onSave={async (path, overwrite) => {
      const failure = await actions.saveAs(tab.key, path, overwrite);
      if (!failure) { setSavingAs(false); setNotice(`Saved as ${path}.`); setError(null); }
      return failure;
    }} />}
  </main>;
}

interface ListItem { id: string; name: string; detail: string; isDefault?: boolean }

/** Objects of one kind with add, rename and remove; names are edited in place, objects keep their ids. */
function NamedList({ title, items, addLabel, onAdd, onRename, onRemove, onDefault }: {
  title: string; items: ListItem[]; addLabel: string; onAdd: (name: string) => boolean; onRename: (id: string, name: string) => boolean;
  onRemove: (id: string) => boolean; onDefault?: (id: string) => boolean;
}) {
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<Record<string, string>>({});
  const commit = (item: ListItem) => {
    const value = editing[item.id];
    if (value !== undefined && value !== item.name && !onRename(item.id, value)) return;
    setEditing(({ [item.id]: _done, ...rest }) => rest);
  };
  return <section className="model-section" aria-label={title}>
    <h2 className="designer-section-title">{title}</h2>
    <ul className="model-list">
      {items.map((item) => <li key={item.id}>
        <input aria-label={`Name of ${item.name}`} value={editing[item.id] ?? item.name} onChange={(event) => setEditing((current) => ({ ...current, [item.id]: event.target.value }))}
          onBlur={() => commit(item)} onKeyDown={(event) => {
            if (event.key === 'Enter') commit(item);
            if (event.key === 'Escape') setEditing(({ [item.id]: _cancelled, ...rest }) => rest);
          }} />
        <span className="field-hint">{item.detail}{item.isDefault ? ' · default' : ''}</span>
        {onDefault && !item.isDefault && <button type="button" className="icon-button" aria-label={`Make ${item.name} the default schema`} title="Make default"
          onClick={() => onDefault(item.id)}><Star size={13} /></button>}
        <button type="button" className="icon-button" aria-label={`Remove ${item.name}`} title="Remove" onClick={() => onRemove(item.id)}><Trash2 size={13} /></button>
      </li>)}
    </ul>
    <form className="model-add" onSubmit={(event: FormEvent) => { event.preventDefault(); if (onAdd(name)) setName(''); }}>
      <input aria-label={addLabel} placeholder={addLabel} value={name} onChange={(event) => setName(event.target.value)} />
      <button type="submit" className="secondary-button"><Plus size={12} /> Add</button>
    </form>
  </section>;
}

function SaveAsDialog({ path, onClose, onSave }: { path: string; onClose: () => void; onSave: (path: string, overwrite: boolean) => Promise<string | null> }) {
  const [target, setTarget] = useState(path);
  const [overwrite, setOverwrite] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <Modal title="Save Model As" description="Type the full path of the new .sqlmodel file." onClose={onClose}>
    <form className="model-form" onSubmit={(event) => { event.preventDefault(); void onSave(target.trim(), overwrite).then(setError); }}>
      <label>File path<input value={target} spellCheck={false} onChange={(event) => setTarget(event.target.value)} /></label>
      <label className="designer-flag"><input type="checkbox" checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)} /> Replace the file if it exists</label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button" disabled={!target.trim()}>Save</button>
      </div>
    </form>
  </Modal>;
}
