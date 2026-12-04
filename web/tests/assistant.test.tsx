import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import frames from '../../tests/fixtures/assistant-session.json';
import { AssistantClient } from '../src/assistant/client';
import { parseReply, SessionStream, type TargetBinding } from '../src/assistant/contract';
import { AgentAvailability } from '../src/components/AgentAvailability';
import { emptyDocument, initialSqlWorkspaceState, sqlWorkspaceReducer } from '../src/reducers/sqlWorkspaceReducer';
import { initialModelingState, modelingReducer } from '../src/modeling/modelingReducer';
import type { OpenedModel } from '../src/models/modeling';

const events = frames.flatMap(({ reply }) => parseReply(JSON.stringify(reply), reply.id).events);

describe('assistant contract', () => {
  it('replays the Python fixture, ignores duplicate deliveries and closes the stream', () => {
    const stream = new SessionStream('s');
    for (const event of events) {
      expect(stream.receive(event)).toBe(true);
      expect(stream.receive(event)).toBe(false);
    }
    expect(stream.turn).toBeNull();
    expect(() => stream.receive({ ...events[1], seq: 11 })).toThrow();
  });

  it('refuses gaps, events for another window session and out-of-order tool requests', () => {
    const stream = new SessionStream('s');
    stream.receive(events[0]);
    expect(() => stream.receive({ ...events[1], session: 'other' })).toThrow();
    expect(() => stream.receive(events[2])).toThrow();
    expect(() => stream.receive(events[1])).toThrow();
    const other = new SessionStream('s');
    other.receive(events[0]);
    expect(() => other.receive({ ...events[2], seq: 2 })).toThrow();
    expect(() => parseReply(JSON.stringify({ id: 'a', events: [{ ...events[2], call: {} }] }), 'a')).toThrow();
  });

  it('binds calls and proposals to a document and closes its session when the document disappears', async () => {
    const pending = [...frames];
    const listeners = new Set<() => void>();
    let revision: number | null = 0;
    const binding: TargetBinding = {
      target: { kind: 'sql', workspace: 'w', document: 'doc' }, revision: () => revision,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    const client = new AssistantClient(() => async frame => {
      const { id, ...request } = JSON.parse(frame);
      const expected = pending.shift()!;
      expect(request).toEqual({ op: expected.request.op, args: expected.request.args });
      return JSON.stringify({ ...expected.reply, id });
    });
    const session = await client.open('fixture', binding);
    await session.start('Suggest an edit');
    await expect(session.answer('wrong', 'x')).rejects.toThrow();
    await session.answer('c', 'One selected statement');
    revision = 1;
    expect((await session.resolve('p', 'accept'))[0]).toMatchObject({ outcome: 'stale' });
    await session.start('Another suggestion');
    await session.cancel();
    revision = null;
    listeners.forEach(listener => listener());
    await session.close();
    expect(listeners.size).toBe(0);
    expect(pending).toHaveLength(0);
  });

  it('reports the desktop requirement in a standalone browser', async () => {
    const close = vi.fn();
    const view = render(<AgentAvailability onClose={close} />);
    expect(await screen.findByText('Local agents require the desktop app.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(close).toHaveBeenCalledOnce();
    view.unmount();
  });

  it('shares the selected SQL, previews a streamed proposal, and applies it only on request', async () => {
    const target = { kind: 'sql', workspace: 'w', document: 'doc' } as const;
    const replace = vi.fn(() => true);
    const read = vi.fn();
    const closed = vi.fn();
    let seq = 0;
    let polls = 0;
    let deferred: { id: string; op: string; args: Record<string, unknown> } | undefined;
    const event = (type: string, data = {}) => ({ type, session: 's', seq: ++seq, ...data });
    vi.stubGlobal('endlessAssistantRequest', async (frame: string) => {
      let request = JSON.parse(frame);
      if (request.op === 'defer') {
        deferred = { ...request.args, id: request.id };
        return JSON.stringify({ id: request.id, pending: true });
      }
      if (request.op === 'collect') { request = deferred; deferred = undefined; }
      const { id, op, args } = request;
      const reply = (...events: unknown[]) => JSON.stringify({ id, events });
      switch (op) {
        case 'providers': return JSON.stringify({ id, events: [], providers: [{ id: 'codex', state: 'ready' }] });
        case 'open': return reply(event('session.opened', { target, provider: 'codex' }));
        case 'start': return reply(event('turn.started', { turn: 't' }));
        case 'poll':
          if (++polls === 1) return reply(event('tool.request', { turn: 't', tool: 'read_summary', call: 'c', revision: 3 }));
          if (polls === 2) return reply(event('proposal', { turn: 't', proposal: 'p', revision: 3, summary: 'SELECT 1;' }));
          return reply(event('text.delta', { turn: 't', text: 'Replacement reviewed.' }), event('turn.completed', { turn: 't', status: 'completed' }));
        case 'toolResult': read(args.summary); return reply(event('tool.answered', { turn: 't', call: 'c' }));
        case 'resolve': return reply(event('proposal.resolved', { turn: 't', proposal: 'p', outcome: args.decision }));
        case 'close': closed(); return reply(event('session.closed'));
        default: throw new Error('Unexpected request');
      }
    });
    const view = render(<AgentAvailability onClose={() => undefined} selection={{
      title: 'Query 1', sql: 'select 1', revision: 3, replace,
      binding: { target, revision: () => 3, subscribe: () => () => undefined },
    }} />);
    try {
      fireEvent.change(await screen.findByLabelText('Ask Codex'), { target: { value: 'Uppercase the query' } });
      fireEvent.click(screen.getByText('Send to Codex'));
      const apply = await screen.findByRole('button', { name: 'Apply to query' });
      expect(read).toHaveBeenCalledWith('select 1');
      expect(replace).not.toHaveBeenCalled();
      fireEvent.click(apply);
      expect(await screen.findByText('Replacement reviewed.')).toBeTruthy();
      expect(replace).toHaveBeenCalledExactlyOnceWith('SELECT 1;');
      view.unmount();
      await waitFor(() => expect(closed).toHaveBeenCalledOnce());
    } finally { view.unmount(); vi.unstubAllGlobals(); }
  });

  it('tracks unsaved edits including undo and redo, independently of selection and disk revision', () => {
    let sql = initialSqlWorkspaceState('editor');
    for (const text of ['select 1', '', 'select 1']) {
      sql = sqlWorkspaceReducer(sql, { type: 'SQL_INPUT_CHANGED', documentId: 'document', sql: text });
    }
    sql = sqlWorkspaceReducer(sql, { type: 'DOCUMENT_OPENED', document: emptyDocument('other', 'Other') });
    expect(sql.documents[0]).toMatchObject({ editRevision: 3 });
    const opened: OpenedModel = { path: 'example.sqlmodel', recovery: null, summary: { name: 'Shop', path: 'example.sqlmodel' },
      document: { format: 'endless.sqlmodel', version: 1, schemas: [], diagrams: [],
        model: { id: 'm', name: 'Shop', revision: 1, author: '', description: '', defaultSchema: '', engine: { plugin: 'mysql', version: 'v' },
          createdAt: '', modifiedAt: '', settings: {} } } };
    let model = modelingReducer(initialModelingState, { type: 'MODEL_OPENED', key: 'tab', opened });
    model = modelingReducer(model, { type: 'MODEL_EDITED', key: 'tab', document: { ...opened.document, model: { ...opened.document.model, name: 'New' } } });
    model = modelingReducer(model, { type: 'MODEL_UNDONE', key: 'tab' });
    model = modelingReducer(model, { type: 'MODEL_REDONE', key: 'tab' });
    expect(model.tabs[0]).toMatchObject({ editRevision: 3, document: { model: { revision: 1 } } });
  });
});
