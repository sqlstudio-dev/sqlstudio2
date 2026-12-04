import { Fragment, useEffect, useState } from 'react';
import { assistantClient } from '../assistant/client';
import { Modal } from './ui/Modal';

const names = { codex: 'Codex', claude: 'Claude Code', fixture: 'Test provider' };
const labels = { ready: 'Ready', unavailable: 'Unavailable', signed_out: 'Signed out' };

export function AgentAvailability({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof assistantClient.availability>> | null>(null);
  useEffect(() => {
    let active = true;
    void assistantClient.availability().then(result => { if (active) setStatus(result); },
      () => { if (active) setStatus({ providers: [], message: 'Could not reach the local assistant helper. Check the desktop Python runtime.' }); });
    return () => { active = false; };
  }, []);
  return <Modal title="Local agents" onClose={onClose}>
    {status?.providers.length ? <dl className="model-inspector-facts">{status.providers.map(provider =>
      <Fragment key={provider.id}><dt>{names[provider.id]}</dt><dd>{labels[provider.state]}</dd></Fragment>)}</dl>
      : <p role="status">{status?.message ?? 'Checking local agents…'}</p>}
  </Modal>;
}
