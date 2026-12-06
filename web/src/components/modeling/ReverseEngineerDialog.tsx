import { useEffect, useRef, useState, type FormEvent } from 'react';
import { modelsApi } from '../../api/modelsApi';
import { sqlApi } from '../../api/sqlApi';
import { useConnections } from '../../hooks/useConnections';
import { listSourceObjects, readModelFromSource, type ReversePreview, type SourceTable } from '../../modeling/reverseEngineering';
import type { ModelEngine, OpenedModel } from '../../models/modeling';
import { pluginFor } from '../../reducers/connectionsReducer';
import { Modal } from '../ui/Modal';

type Stage =
  | { kind: 'source' }
  | { kind: 'schemas'; names: string[] }
  | { kind: 'tables'; tables: SourceTable[] }
  | { kind: 'preview'; preview: ReversePreview };

const TABLE_LIMIT = 1000;
const tableKey = (table: SourceTable) => JSON.stringify([table.schema, table.name]);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'The operation failed.';

export function ReverseEngineerDialog({ engines, onOpen, onClose }: {
  engines: ModelEngine[]; onOpen: (model: OpenedModel) => void; onClose: () => void;
}) {
  const { state, markUsed, reload } = useConnections();
  const profiles = state.connections.flatMap((connection) => {
    const plugin = pluginFor(state.plugins, connection);
    const engine = engines.find((item) => item.id === plugin?.id);
    return plugin?.available && plugin.schemaBrowser && plugin.tableDesigner && engine ? [{ connection, engine }] : [];
  });
  const [profileId, setProfileId] = useState('');
  const profile = profiles.find((item) => item.connection.id === profileId);
  const [password, setPassword] = useState('');
  const [version, setVersion] = useState('');
  const [name, setName] = useState('');
  const [stage, setStage] = useState<Stage>({ kind: 'source' });
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const sessionId = useRef<string | null>(null);
  const saving = useRef(false);

  const releaseSession = async () => {
    const id = sessionId.current;
    sessionId.current = null;
    if (id) await sqlApi.closeSession(id);
  };
  useEffect(() => () => {
    request.current?.abort();
    void releaseSession().catch(() => undefined);
  }, []);

  const work = async (label: string, operation: (signal: AbortSignal) => Promise<void>) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError(null);
    setProgress(label);
    try {
      await operation(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setProgress(null);
    }
  };
  const toggle = (id: string) => setSelection((selected) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const connect = (event: FormEvent) => {
    event.preventDefault();
    if (!profile || !version || !name.trim()) return;
    void work('Connecting and reading schemas…', async (signal) => {
      setPassword('');
      const session = await sqlApi.createSession(profile.connection.id, password, profile.connection);
      if (signal.aborted) {
        await sqlApi.closeSession(session.sessionId);
        return;
      }
      sessionId.current = session.sessionId;
      markUsed(profile.connection.id);
      try {
        const schemas = await listSourceObjects(session.sessionId, 'schemas', signal);
        if (signal.aborted) return;
        if (!schemas.length) throw new Error('The connection has no accessible schemas.');
        const preferred = schemas.find((schema) => schema.name === session.database);
        setSelection(new Set(preferred ? [preferred.name] : []));
        setStage({ kind: 'schemas', names: schemas.map((schema) => schema.name) });
      } catch (failure) {
        await releaseSession();
        throw failure;
      }
    });
  };

  const listTables = () => {
    const id = sessionId.current;
    if (!id || !selection.size) return;
    void work('Reading tables in selected schemas…', async (signal) => {
      const tables: SourceTable[] = [];
      for (const schema of selection) {
        const items = await listSourceObjects(id, 'tables', signal, schema);
        tables.push(...items.map((item) => ({ schema, name: item.name })));
      }
      if (signal.aborted) return;
      if (!tables.length) throw new Error('No accessible tables were found in the selected schemas.');
      setSelection(new Set(tables.length <= TABLE_LIMIT ? tables.map(tableKey) : []));
      setStage({ kind: 'tables', tables });
    });
  };

  const previewModel = (tables: SourceTable[]) => {
    const id = sessionId.current;
    if (!id || !profile || !tables.length || tables.length > TABLE_LIMIT) return;
    void work(`Reading 0 of ${tables.length} table definitions…`, async (signal) => {
      const preview = await readModelFromSource({
        sessionId: id, tables, name: name.trim(), engine: profile.engine.id, version, signal,
        onProgress: (done) => setProgress(`Reading ${done} of ${tables.length} table definitions…`),
      });
      if (signal.aborted) return;
      await releaseSession();
      if (!signal.aborted) setStage({ kind: 'preview', preview });
    });
  };

  const save = (preview: ReversePreview) => {
    if (request.current) return;
    saving.current = true;
    void work('Saving the model…', async () => {
      try { onOpen(await modelsApi.importDocument(preview.document)); }
      finally { saving.current = false; }
    });
  };
  const close = () => { if (!saving.current) onClose(); };
  const busy = progress !== null;

  return <Modal title="Reverse Engineer" onClose={close} panelClassName="model-engineering-modal"
    description="Read table definitions through a saved connection and create an offline model. Table rows, views, and routines are outside this import.">
    {error && <p className="home-notice error" role="alert">{error}</p>}
    {progress && <p role="status">{progress}</p>}
    {stage.kind === 'source' && <form className="model-form" onSubmit={connect}>
      {state.status === 'loading' && <p role="status">Loading saved connections…</p>}
      {state.status === 'error' && <p role="alert">{state.error} <button type="button" className="secondary-button" onClick={reload}>Retry</button></p>}
      {state.status === 'ready' && !profiles.length && <p>Add a saved connection whose Python plugin supports schema browsing and table definitions.</p>}
      <label>Source connection
        <select required disabled={busy} value={profileId} onChange={(event) => {
          setProfileId(event.target.value);
          setPassword('');
          setVersion('');
        }}>
          <option value="">Choose a connection</option>
          {profiles.map(({ connection }) => <option key={connection.id} value={connection.id}>{connection.name} ({connection.host}:{connection.port})</option>)}
        </select>
      </label>
      <label>Password<input type="password" autoComplete="current-password" value={password} disabled={busy} onChange={(event) => setPassword(event.target.value)} /></label>
      <label>Model name<input required maxLength={200} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} /></label>
      <label>Target version<select required value={version} disabled={busy || !profile} onChange={(event) => setVersion(event.target.value)}>
        <option value="">Choose a version</option>
        {profile?.engine.versions.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select></label>
      <button type="submit" className="run-button" disabled={busy || !profile || !version || !name.trim()}>Connect and list schemas</button>
    </form>}
    {stage.kind === 'schemas' && <>
      <fieldset disabled={busy} className="model-import-items"><legend>Select schemas</legend>
        {stage.names.map((schema) => <label key={schema}><input type="checkbox" checked={selection.has(schema)} onChange={() => toggle(schema)} />{schema}</label>)}
      </fieldset>
      <button type="button" className="run-button" disabled={busy || !selection.size} onClick={listTables}>List tables</button>
    </>}
    {stage.kind === 'tables' && <>
      <p>{selection.size} selected. Up to {TABLE_LIMIT} tables per import.</p>
      <fieldset disabled={busy} className="model-import-items"><legend>Select tables</legend>
        {stage.tables.length <= TABLE_LIMIT && <button type="button" className="secondary-button"
          onClick={() => setSelection(new Set(selection.size === stage.tables.length ? [] : stage.tables.map(tableKey)))}>
          {selection.size === stage.tables.length ? 'Clear selection' : 'Select all'}
        </button>}
        {stage.tables.map((table) => <label key={tableKey(table)}><input type="checkbox" checked={selection.has(tableKey(table))}
          onChange={() => toggle(tableKey(table))} />{table.schema}.{table.name}</label>)}
      </fieldset>
      <button type="button" className="run-button" disabled={busy || !selection.size || selection.size > TABLE_LIMIT}
        onClick={() => previewModel(stage.tables.filter((table) => selection.has(tableKey(table))))}>Preview import</button>
    </>}
    {stage.kind === 'preview' && <>
      <h3>{stage.preview.document.model.name}</h3>
      <ul className="model-import-items" aria-label="Tables in the model">
        {stage.preview.document.schemas.flatMap((schema) => schema.tables.map((table) =>
          <li key={table.id}>{schema.name}.{table.definition.name} ({table.definition.columns.length} columns)</li>))}
      </ul>
      {stage.preview.warnings.length > 0 && <ul className="model-engineering-warnings" aria-label="Import warnings">
        {stage.preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
      </ul>}
      <button type="button" className="run-button" disabled={busy} onClick={() => save(stage.preview)}>Create model</button>
    </>}
    <div className="dialog-actions"><button type="button" className="secondary-button" disabled={saving.current} onClick={close}>Cancel</button></div>
  </Modal>;
}
