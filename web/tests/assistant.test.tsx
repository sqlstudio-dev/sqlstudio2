import { describe, expect, it, vi } from 'vitest';
import frames from '../../tests/fixtures/assistant-session.json';
import { AssistantClient } from '../src/assistant/client';
import { parseReply, SessionStream, type Commands, type TargetBinding } from '../src/assistant/contract';
import { emptyDocument, initialSqlWorkspaceState, sqlWorkspaceReducer } from '../src/reducers/sqlWorkspaceReducer';
import { initialModelingState, modelingReducer } from '../src/modeling/modelingReducer';
import type { OpenedModel } from '../src/models/modeling';

const events = frames.flatMap(({ reply }) => parseReply(JSON.stringify(reply), reply.id).events);

describe('assistant contract', () => {
  it('keeps polling an answer after 6.3 seconds behind a status request', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const status = Promise.withResolvers<void>();
    const client = new AssistantClient(() => async frame => {
      const { id, op } = JSON.parse(frame);
      if (op === 'providers') {
        await status.promise;
        return JSON.stringify({ id, events: [], providers: [] });
      }
      if (op === 'open') return JSON.stringify({ id, events: [events[0]] });
      if (op === 'start') return JSON.stringify({ id, events: [events[1]] });
      return JSON.stringify({ id, events: [{ ...events[1], seq: 3, type: 'text.delta', text: 'continued' }] });
    });
    try {
      const session = await client.open('fixture', { target: { kind: 'sql', workspace: 'w', document: 'doc' },
        revision: () => 0, subscribe: () => () => undefined });
      await session.start('Hello');
      const check = client.availability();
      await Promise.resolve();
      const poll = session.poll();
      clock.mockReturnValue(6300);
      status.resolve();
      await check;
      expect(await poll).toMatchObject([{ type: 'text.delta', text: 'continued' }]);
    } finally { clock.mockRestore(); }
  });

  it('never ends an open conversation because a request waited 6.3 seconds behind a status check', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const target = { kind: 'sql', workspace: 'w', document: 'doc' } as const;
    const call = { session: 's', target, turn: 't' };
    const requests: { [K in keyof Commands]: Commands[K] } = {
      providers: {}, models: { provider: 'claude' }, signIn: { provider: 'claude' }, open: { provider: 'claude', target, revision: 0 },
      start: { session: 's', target, revision: 0, prompt: 'Hello' }, poll: { session: 's', target }, close: { session: 's', target }, cancel: call,
      toolResult: { ...call, call: 'c', revision: 0, result: {} }, claimProposal: { ...call, proposal: 'p' },
      resolve: { ...call, proposal: 'p', decision: 'accept', revision: 0, detail: '' },
    };
    try {
      const expired: string[] = [];
      for (const op of Object.keys(requests) as (keyof Commands)[]) {
        clock.mockReturnValue(0);
        const status = Promise.withResolvers<void>();
        const reached: string[] = [];
        const client = new AssistantClient(() => async frame => {
          const { id, op } = JSON.parse(frame);
          reached.push(op);
          if (reached.length === 1) await status.promise;
          return JSON.stringify({ id, events: [], providers: [] });
        });
        const check = client.availability();
        await Promise.resolve();
        const waiting = client.request(op, requests[op]).then(() => true, () => false);
        clock.mockReturnValue(6300);
        status.resolve();
        await check;
        const answered = await waiting;
        expect(reached).toEqual(answered ? ['providers', op] : ['providers']);
        if (!answered) expired.push(op);
      }
      // None of these is sent for a conversation that is already open.
      expect(expired).toEqual(['providers', 'models', 'signIn', 'open']);
    } finally { clock.mockRestore(); }
  });

  it('accepts a full helper batch of 16 events and rejects a seventeenth', () => {
    const reply = (count: number) => JSON.stringify({ id: 'a', events: Array.from({ length: count }, (_, i) =>
      ({ type: 'text.delta', session: 's', turn: 't', seq: i + 1, text: 'a' })) });
    expect(parseReply(reply(16), 'a').events).toHaveLength(16);
    expect(() => parseReply(reply(17), 'a')).toThrow('Invalid assistant events');
  });

  it('replays the Python fixture, ignores duplicate deliveries and closes the stream', () => {
    const stream = new SessionStream('s');
    for (const event of events) {
      expect(stream.receive(event)).toBe(true);
      expect(stream.receive(event)).toBe(false);
    }
    expect(stream.turn).toBeNull();
    expect(() => stream.receive({ ...events[1], seq: 12 })).toThrow();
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
    await expect(session.answer('wrong', 0, {})).rejects.toThrow();
    const proposed = await session.answer('c', 0, frames[2].request.args.result!);
    expect(proposed[1]).toMatchObject({ type: 'proposal', change: { tool: 'propose_sql_edit', replacement: expect.any(String) } });
    revision = 1;
    expect((await session.resolve('p', 'stale', 1, 'The query changed after it was shared.'))[0]).toMatchObject({ outcome: 'stale' });
    await session.start('Another suggestion');
    await session.cancel();
    revision = null;
    listeners.forEach(listener => listener());
    await session.close();
    expect(listeners.size).toBe(0);
    expect(pending).toHaveLength(0);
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
