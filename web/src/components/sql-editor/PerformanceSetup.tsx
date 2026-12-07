import { useState } from 'react';
import { Timer } from 'lucide-react';
import { sqlApi, type AdministrationTable } from '../../api/sqlApi';

const presets = [
  ['enable', 'Fully enabled', 'Enable and time instruments and enable consumers. This increases monitoring overhead.'],
  ['reset', 'Server defaults', 'Restore the MySQL sys schema instrumentation defaults.'],
  ['disable', 'Disabled', 'Disable adjustable instruments and consumers. MySQL keeps its built-in Performance Schema memory instruments enabled.'],
  ['clear', 'Clear event histories', 'Permanently clear statement, stage, wait and transaction history tables.'],
] as const;
export function PerformanceSetup({ session, table, refresh, name }: {
  session: string; table: AdministrationTable; refresh: () => void; name?: string;
}) {
  const [advanced, setAdvanced] = useState(false), [pending, setPending] = useState(''), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [filter, setFilter] = useState('');
  const enabled = table.rows.filter(r => r[2] === 'YES').length;
  const choice = presets.find(p => p[0] === pending);
  async function apply() {
    setBusy(true); setError('');
    try { await sqlApi.configureInstrumentation(session, pending); refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Change failed.'); }
    finally { setBusy(false); setPending(''); }
  }
  return <section><div className="admin-controls"><button aria-pressed={!advanced} onClick={() => setAdvanced(false)}>Easy Setup</button>
    <button aria-pressed={advanced} onClick={() => setAdvanced(true)}>Show Advanced</button></div>
    {advanced ? <><input aria-label="Filter instruments and consumers" placeholder="Filter instruments and consumers" value={filter} onChange={e => setFilter(e.target.value)} />
      <div className="admin-table-scroll"><table className="administration-table"><thead><tr>{table.columns.map(c => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{table.rows.filter(r => r.join(' ').toLowerCase().includes(filter.toLowerCase())).map(r =>
          <tr key={String(r[0]) + r[1]}>{r.map((v, i) => <td key={i}>{v}</td>)}</tr>)}</tbody></table></div></>
      : <div className="admin-setup"><Timer size={64} /><h2>Performance Schema</h2><strong>{table.scope}</strong>
        <meter aria-label="Enabled instruments and consumers" min={0} max={Math.max(1, table.rows.length)} value={enabled} /><p>{enabled} of {table.rows.length} sampled instruments and consumers enabled</p>
        <div className="setup-presets">{presets.slice(0, 3).map(([id, label]) => <button key={id} disabled={busy || !table.rows.length} onClick={() => setPending(id)}>{label}</button>)}</div></div>}
    {table.truncated && <p>Showing the first 4,096 settings.</p>}
    <footer className="admin-controls"><button disabled={busy || !table.rows.length} onClick={() => setPending('clear')}>Clear event histories</button>
      <button disabled={busy} onClick={refresh}>Refresh</button></footer>
    {choice && <section className="admin-confirm" aria-label="Confirm server change"><strong>{choice[1]} · {name || 'Current server'}</strong>
      <p>{choice[2]}</p><button disabled={busy} onClick={() => void apply()}>Confirm change</button> <button disabled={busy} onClick={() => setPending('')}>Cancel</button></section>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
