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

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { apiFetch, apiRuntime } from '../../api/apiRuntime';
import { endpointText } from '../../assistant/databaseTools';
import { visibleText } from '../../assistant/visibleText';
import { isFileEngine } from '../../models/connectionFields';
import type { ConnectionProfile } from '../../models/sql';
import { CodeBlock } from '../CodeBlock';

type Prompt = Pick<ConnectionProfile, 'name' | 'type' | 'host' | 'port' | 'username' | 'database'> & {
  id: string;
  client: string;
} & (
  | { tool: 'run_query'; input: { sql: string; max_rows: number | null } }
  | { tool: 'inspect_schema'; input: { schema: string | null; table: string | null } }
);

const path = '/api/mcp/consent';

/** One long poll, also while a dialog is open, so a withdrawn request disappears immediately. */
export function McpConsent() {
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  useEffect(() => {
    if (!apiRuntime.credential) return;
    const controller = new AbortController();
    const { signal } = controller;
    let current = '';
    let retry: number | undefined;
    const poll = async () => {
      while (!signal.aborted) {
        try {
          const response = await apiFetch(path + '?current=' + encodeURIComponent(current), { signal, cache: 'no-store' });
          if (!response.ok) throw new Error();
          const next: Prompt | null = await response.json();
          if (signal.aborted) return;
          current = next?.id ?? '';
          setPrompt(next);
        } catch {
          if (signal.aborted) return;
          setPrompt(null);
          current = '';
          retry = window.setTimeout(poll, 2000);
          return;
        }
      }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(retry); };
  }, []);
  return prompt && <ConsentDialog key={prompt.id} prompt={prompt} />;
}

function ConsentDialog({ prompt }: { prompt: Prompt }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const decline = useRef<HTMLButtonElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<'ready' | 'sending' | 'failed'>('ready');
  const [canAllow, setCanAllow] = useState(false);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    decline.current?.focus();
    const timer = window.setTimeout(() => setCanAllow(true), 700);
    return () => {
      window.clearTimeout(timer);
      pending.current?.abort();
      element.close();
    };
  }, []);

  const answer = async (allow: boolean) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus('sending');
    try {
      const response = await apiFetch(path, {
        method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: prompt.id, allow }),
      });
      // The poll is authoritative, including when another page answered or the request expired.
      if (!response.ok && response.status !== 409) throw new Error();
    } catch {
      if (!controller.signal.aborted) {
        pending.current = null;
        setStatus('failed');
        decline.current?.focus();
      }
    }
  };

  const client = visibleText(prompt.client || 'Unknown client');
  return <dialog ref={dialog} className="modal-panel mcp-consent" aria-labelledby="mcp-question"
    onCancel={event => { event.preventDefault(); void answer(false); }} onKeyDown={event => event.stopPropagation()}>
    <header className="modal-header"><h2 id="mcp-question">Allow this external assistant to read the connection?</h2></header>
    <div className="modal-body dialog-form">
      <dl className="connect-summary">
        <dt>Client (self-reported)</dt><dd><bdi>{client}</bdi></dd>
        <dt>Connection</dt><dd>{visibleText(prompt.name)} ({visibleText(prompt.type)})</dd>
        <dt>Endpoint</dt><dd>{visibleText(endpointText(prompt))}</dd>
        <dt>Database</dt><dd>{isFileEngine(prompt.type) ? 'main' : visibleText(prompt.database || 'Server default')}</dd>
        <dt>Tool</dt><dd>{prompt.tool}</dd>
      </dl>
      {prompt.tool === 'run_query' ? <>
        <p className="form-note">Requested row limit · {prompt.input.max_rows ?? 'default'}</p>
        <CodeBlock label="SQL" text={prompt.input.sql} />
      </> : <CodeBlock label="Schema request" text={JSON.stringify(prompt.input, null, 2)} />}
      <p className="form-note">Allow shares schema details and query results for this connection for the rest of this MCP session.
        Further reads will run without asking again until the session ends, the app restarts or access is revoked.</p>
      {status === 'failed' && <p className="form-error" role="alert">Could not send your decision. Try again.</p>}
      <div className="dialog-actions">
        <button ref={decline} className="secondary-button" disabled={status === 'sending'} onClick={() => void answer(false)}>Don't allow</button>
        <button className="run-button" disabled={!canAllow || status === 'sending'} onClick={() => void answer(true)}>Allow</button>
      </div>
    </div>
  </dialog>;
}
