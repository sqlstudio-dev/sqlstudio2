import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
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
