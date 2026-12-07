import { useEffect, useState } from 'react';
import { sqlApi, type AdministrationTable, type RestoreJob } from '../../api/sqlApi';
import { ApiError } from '../../api/apiError';

export function DataRestore({ session, name, table }: { session: string; name?: string; table: AdministrationTable }) {
  const key = 'mysql-restore/' + session;
  const [jobId, setJobId] = useState(() => sessionStorage.getItem(key) ?? '');
  const [job, setJob] = useState<RestoreJob>(), [error, setError] = useState('');
  const [file, setFile] = useState<File>(), [schema, setSchema] = useState(''), [confirm, setConfirm] = useState('');
  const [preview, setPreview] = useState(''), [uploading, setUploading] = useState(false), [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setPreview('');
    if (file?.name.toLowerCase().endsWith('.sql')) {
      void file.slice(0, 2048).text().then(text => { if (active) setPreview(text.split(/\r?\n/).slice(0, 10).join('\n')); },
        () => { if (active) setError('Could not read the selected file.'); });
    }
    return () => { active = false; };
  }, [file]);
  useEffect(() => {
    if (!jobId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await sqlApi.restoreStatus(session, jobId, controller.signal);
        if (controller.signal.aborted) return;
        setJob(next); setError('');
        if (next.status === 'running' || next.status === 'cancelling') timer = setTimeout(poll, 800);
      } catch (e) {
        if (controller.signal.aborted) return;
        if (e instanceof ApiError && e.status === 404) {
          sessionStorage.removeItem(key); setJobId(''); setJob(undefined); setConfirm('');
          setError('Restore history is unavailable. Inspect the target before submitting another dump.');
        } else setError(e instanceof Error ? e.message : 'Status unavailable.');
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [jobId, session, retry, key]);
  async function restore() {
    if (!file || !schema || schema !== confirm) return;
    setUploading(true); setError('');
    try {
      const id = await sqlApi.startRestore(session, file, schema, confirm, crypto.randomUUID());
      sessionStorage.setItem(key, id); setJobId(id);
    } catch (e) { setError(e instanceof Error ? e.message : 'Restore failed.'); }
    finally { setUploading(false); }
  }
  const running = job?.status === 'running' || job?.status === 'cancelling';
  const finished = job && !running;
  return <section className="admin-restore">
    {!jobId && <fieldset disabled={uploading}><legend>Restore a MySQL dump</legend>
      <label>Source file <input type="file" accept=".sql,.zip" onChange={e => { setFile(e.target.files?.[0]); setConfirm(''); setError(''); }} /></label>
      <label>Default schema <select value={schema} onChange={e => { setSchema(e.target.value); setConfirm(''); }}>
        <option value="">Select a schema</option>{table.rows.map(([s]) => <option key={String(s)}>{s}</option>)}</select></label>
      {file && <p>{file.name} · {file.size.toLocaleString()} bytes · {name}</p>}
      {preview && <details><summary>Preview SQL</summary><pre>{preview}</pre></details>}
      {file && schema && <><p>The dump runs on {name} with {schema} as its initial schema. Its SQL can switch schemas, replace data, and commit changes before a failure or cancellation.</p>
        <label>Type {schema} to confirm <input value={confirm} onChange={e => setConfirm(e.target.value)} /></label></>}
      {table.scope && <p>{table.scope}</p>}
      {file && file.size > 256 * 1024 * 1024 && <p role="alert">Maximum upload size is 256 MiB.</p>}
      <button disabled={!file || !/\.(sql|zip)$/i.test(file.name) || !file.size || file.size > 256 * 1024 * 1024 || !schema || confirm !== schema || !!table.scope} onClick={() => void restore()}>Start restore</button>
    </fieldset>}
    {(uploading || jobId) && <div role="status" className="admin-transfer" data-state={job?.status}>
      <strong>{uploading ? 'Uploading dump' : 'Restore ' + (job?.status ?? 'starting')}</strong>
      <progress aria-label="Restore progress" max={job?.progress.total || 1} value={job?.progress.total ? job.progress.completed : undefined} />
      {job?.progress.total && <span>{job.progress.completed} of {job.progress.total} files completed</span>}
      {job?.progress.current && <p>{job.progress.current}</p>}
      {job?.status === 'failed' && <p>{job.error}</p>}
      {(job?.status === 'failed' || job?.status === 'cancelled') && <p>Inspect the target before retrying. Earlier statements may have committed.</p>}
      {running && <button disabled={job.status === 'cancelling'} onClick={() => void sqlApi.cancelRestore(session, jobId).then(setJob, e => setError(String(e)))}>Cancel restore</button>}
      {finished && <button onClick={() => { sessionStorage.removeItem(key); setJobId(''); setJob(undefined); setFile(undefined); setConfirm(''); }}>New restore</button>}
    </div>}
    {error && <p role="alert">{error} {jobId && <button onClick={() => setRetry(n => n + 1)}>Retry status</button>}</p>}
  </section>;
}
