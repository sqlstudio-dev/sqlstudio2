import { useState } from 'react';
import type { AdministrationTable } from '../../api/sqlApi';

const descriptions: Record<string, string> = {
  aborted_clients: 'Client connections that closed without a clean disconnect.',
  aborted_connects: 'Failed attempts to connect to the server.',
  bytes_received: 'Bytes received from clients.', bytes_sent: 'Bytes sent to clients.',
  threads_connected: 'Currently open connections.', threads_running: 'Threads actively executing commands.',
  uptime: 'Seconds since the server started.', max_connections: 'Maximum simultaneous client connections.',
  hostname: 'Server host name.', port: 'TCP port for client connections.', version: 'Server version.',
  autocommit: 'Whether statements commit automatically.', datadir: 'Directory containing server data.',
};
function category(key: string) {
  if (key.startsWith('com_')) return 'Commands';
  return /^(innodb|ssl|tls|binlog|handler|mysqlx|performance_schema|replica|key|ndb|connection|thread|table)_/.exec(key)?.[1] ?? 'General';
}
export function ServerVariables({ table, refresh }: { table: AdministrationTable; refresh: () => void }) {
  const [kind, setKind] = useState('STATUS'), [scope, setScope] = useState('GLOBAL');
  const [group, setGroup] = useState('All'), [search, setSearch] = useState(''), [selected, select] = useState('');
  const [message, setMessage] = useState('');
  const rows = table.rows.filter(r => r[0] === scope && r[1] === kind).map(r => {
    const name = String(r[2]), key = name.toLowerCase(), value = String(r[3] ?? '');
    const description = descriptions[key] ?? (key.startsWith('com_') ? 'Count of ' + key.slice(4).replaceAll('_', ' ') + ' commands.' : '');
    return { name, value, description, group: category(key) };
  });
  const categories = ['All', ...Array.from(new Set(rows.map(r => r.group))).sort()];
  const visible = rows.filter(r => (group === 'All' || r.group === group) &&
    [r.name, r.value, r.description].some(s => s.toLowerCase().includes(search.toLowerCase())));
  async function copy(all: boolean) {
    const text = all ? table.rows.filter(r => r[0] === scope).map(r => r.slice(1).join('\t')).join('\n')
      : visible.filter(r => r.name === selected).map(r => [r.name, r.value].join('\t')).join('\n');
    try { await navigator.clipboard.writeText(text); setMessage('Copied to clipboard.'); }
    catch { setMessage('Clipboard access is unavailable.'); }
  }
  return <section><div className="admin-controls">{['STATUS', 'VARIABLES'].map(k =>
    <button key={k} aria-pressed={kind === k} onClick={() => { setKind(k); setGroup('All'); select(''); }}>
      {k === 'STATUS' ? 'Status Variables' : 'System Variables'}</button>)}
    <select aria-label="Variable scope" value={scope} onChange={e => { setScope(e.target.value); setGroup('All'); select(''); }}>
      <option value="GLOBAL">Global</option><option value="SESSION">Session</option></select></div>
    <div className="admin-variable-browser"><aside><input type="search" aria-label="Filter variables" placeholder="Filter variables" value={search} onChange={e => setSearch(e.target.value)} />
      <h3>Category</h3>{categories.map(c => <button key={c} aria-pressed={group === c} onClick={() => setGroup(c)}>{c}</button>)}</aside>
      <div className="admin-table-scroll"><table className="administration-table"><thead><tr><th>Name</th><th>Value</th><th>Description</th></tr></thead>
        <tbody>{visible.map(r => <tr key={r.name} className={selected === r.name ? 'active-row' : ''}>
          <td><button onClick={() => select(r.name)} aria-pressed={selected === r.name}>{r.name}</button></td><td>{r.value}</td><td>{r.description}</td></tr>)}</tbody></table>
        {!visible.length && <p>No matching variables.</p>}</div></div>
    {table.truncated && <p>Showing up to 2,048 entries per scope and type.</p>}
    <footer className="admin-controls"><button onClick={() => void copy(true)}>Copy {scope.toLowerCase()} status and variables</button>
      <button disabled={!visible.some(r => r.name === selected)} onClick={() => void copy(false)}>Copy selected</button>
      <button onClick={refresh}>Refresh</button><span role="status">{message}</span></footer>
  </section>;
}
