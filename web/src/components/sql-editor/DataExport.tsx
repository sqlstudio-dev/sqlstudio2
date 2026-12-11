import { useEffect, useRef, useState } from 'react';
import { sqlApi, type AdministrationTable } from '../../api/sqlApi';

export function DataExport({ session, table, refresh, source: initial }: { session: string; table: AdministrationTable; refresh: () => void; source?: { schema: string; table: string } }) {
  const schemas = [...new Set(table.rows.map(row => String(row[0])))];
  const [schema, setSchema] = useState(initial?.schema ?? schemas[0] ?? '');
  const [selection, setSelection] = useState<Map<string, string[]>>(() => initial ? new Map([[initial.schema, [initial.table]]]) : new Map());
  const objects = selection.get(schema) ?? [];
  const [encoding, setEncoding] = useState('utf-8'), [advanced, setAdvanced] = useState(false);
  const [format, setFormat] = useState(initial ? 'csv' : 'sql'), [mode, setMode] = useState('both'), [delimiter, setDelimiter] = useState(',');
  const [progress, showProgress] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [options, setOptions] = useState({ triggers: true, events: false, routines: false, create_schema: false, transaction: true });
  const [columns, setColumns] = useState<string[]>([]), [selected, setSelected] = useState<string[]>([]);
  const [columnError, setColumnError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const dataFile = format === 'csv' || format === 'json';
  const groups = [...selection].filter(([, names]) => names.length).map(([schema_name, names]) => ({ schema_name, objects: names }));
  const count = groups.reduce((n, item) => n + item.objects.length, 0);
  function setObjects(names: string[]) {
    setSelection(previous => new Map(dataFile ? [] : previous).set(schema, names));
  }
  const source = dataFile && objects.length === 1 ? objects[0] : '';
  useEffect(() => {
    const controller = new AbortController();
    setColumns([]); setSelected([]); setColumnError('');
    async function load() {
      if (!source) return;
      const names: string[] = [];
      while (!controller.signal.aborted) {
        const page = await sqlApi.metadata(session, { kind: 'columns', schema, table: source, offset: names.length, limit: 200 }, controller.signal);
        if (controller.signal.aborted) return;
        if (page.type === 'error') throw new Error(page.error.message);
        names.push(...page.items.map(c => c.name));
        if (!page.hasMore || !page.items.length) break;
      }
      if (!controller.signal.aborted) { setColumns(names); setSelected(names); }
    }
    void load().catch(e => { if (!controller.signal.aborted) setColumnError(String(e)); });
    return () => controller.abort();
  }, [schema, source, session]);
  function choose(name: string) {
    setObjects(objects.includes(name) ? objects.filter(n => n !== name) : dataFile ? [name] : [...objects, name]);
  }
  async function start() {
    const controller = new AbortController(); request.current = controller;
    setBusy(true); setFailed(false); showProgress(true); setMessage('Preparing export…');
    try {
      const [first, ...others] = groups;
      const blob = await sqlApi.exportData(session, { ...first, additional_schemas: others, format, mode, ...options,
        columns: dataFile ? selected : [], delimiter, encoding }, controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = (dataFile ? source : others.length ? 'mysql-export' : first.schema_name) + '.' + (format === 'project' ? 'zip' : format);
      link.click(); setTimeout(() => URL.revokeObjectURL(url), 30000);
      setMessage('Download started · ' + link.download + ' · ' + blob.size.toLocaleString() + ' bytes');
    } catch (e) { if (!controller.signal.aborted) { setFailed(true); setMessage(e instanceof Error ? e.message : 'Export failed.'); } }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  const available = table.rows.filter(r => r[0] === schema);
  const present = new Set(table.rows.map(row => JSON.stringify([row[0], row[1]])));
  const selectionAvailable = groups.every(g => g.objects.every(n => present.has(JSON.stringify([g.schema_name, n])))) ||
    (initial && source === initial.table && schema === initial.schema);
  return <section><div className="admin-controls"><button disabled={busy} aria-pressed={!progress} onClick={() => showProgress(false)}>Object Selection</button>
    <button aria-pressed={progress} onClick={() => showProgress(true)}>Export Progress</button></div>
    {progress ? <div role="status" className="admin-transfer" data-state={busy ? 'running' : failed ? 'failed' : message ? 'completed' : 'idle'}>
      {busy && <progress aria-label="Export in progress" />} <p>{message || 'Ready for export.'}</p></div> : <>
      <fieldset><legend>Tables to Export</legend><div className="admin-export-lists"><div><h3>Schema</h3>{schemas.map(s =>
        <div key={s} className="export-schema">{!dataFile && <input type="checkbox" aria-label={'Export schema ' + s} checked={!!selection.get(s)?.length}
          onChange={e => { setSchema(s); setSelection(new Map(selection).set(s, e.target.checked ? table.rows.filter(r => r[0] === s).map(r => String(r[1])) : [])); }} />}
          <button aria-pressed={schema === s} onClick={() => { setSchema(s); if (dataFile && schema !== s) setSelection(new Map()); }}>{s}</button></div>)}</div>
        <div><h3>Schema objects</h3>{available.map(r => <label key={String(r[1])}><input type="checkbox" checked={objects.includes(String(r[1]))}
          onChange={() => choose(String(r[1]))} /> {r[1]} <small>{r[2] === 'VIEW' ? 'view' : ''}</small></label>)}</div></div>
        {table.truncated && <p>Showing the first 5,000 visible objects.</p>}
        <div className="admin-controls"><span>{count} selected</span>{!dataFile && ['Tables', 'Views'].map(label =>
          <button key={label} onClick={() => setObjects([...new Set([...objects, ...available.filter(r => (r[2] === 'VIEW') === (label === 'Views')).map(r => String(r[1]))])])}>Select {label}</button>)}
          <button onClick={() => setSelection(new Map())}>Unselect all</button></div></fieldset>
      <fieldset><legend>Export options</legend><label>Destination <select value={format} onChange={e => { setFormat(e.target.value); if (['csv','json'].includes(e.target.value)) setSelection(new Map([[schema, objects.slice(0, 1)]])); }}>
        <option value="sql">Self-contained SQL file</option><option value="project">Dump project (ZIP)</option><option value="csv">Table data (CSV)</option><option value="json">Table data (JSON)</option></select></label>
        {dataFile ? <><p>Select one table and the columns to export.</p>
          <label>Encoding <select value={encoding} onChange={e => setEncoding(e.target.value)}><option value="utf-8">UTF-8</option><option value="utf-8-sig">UTF-8 with BOM</option><option value="utf-16">UTF-16</option></select></label>
          {format === 'csv' && <label>Separator <select value={delimiter} onChange={e => setDelimiter(e.target.value)}><option value=",">Comma</option><option value=";">Semicolon</option><option value={'\t'}>Tab</option></select></label>}
          {columnError && <p role="alert">{columnError}</p>}
          <div className="export-columns">{columns.map(c => <label key={c}><input type="checkbox" checked={selected.includes(c)} onChange={() => setSelected(selected.includes(c) ? selected.filter(x => x !== c) : [...selected, c])} />{c}</label>)}</div></>
        : <><label>Contents <select value={mode} onChange={e => setMode(e.target.value)}><option value="both">Structure and data</option><option value="structure">Structure only</option><option value="data">Data only</option></select></label>
          <button aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>Advanced options</button>
          <div className="export-columns">{([['routines','Stored routines'],['events','Events'],['triggers','Triggers'],['transaction','Single transaction per dump invocation'],['create_schema','Include create schema']] as const).filter(([k]) => advanced || !['transaction','create_schema'].includes(k)).map(([k,label]) =>
            <label key={k}><input type="checkbox" checked={options[k]} onChange={() => setOptions({ ...options, [k]: !options[k] })} />{label}</label>)}</div></>}
      </fieldset>{!dataFile && table.scope && <p role="status">{table.scope}</p>}<footer className="admin-controls"><button onClick={refresh}>Refresh objects</button>
        <button disabled={!count || !selectionAvailable || (dataFile && !selected.length)} onClick={() => void start()}>Start Export</button></footer>
    </>}</section>;
}
