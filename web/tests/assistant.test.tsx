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

  it('collects a late answer before the next request, closes a session it opened and keeps serving other conversations', async () => {
    vi.useFakeTimers();
    // As the real helper: one request at a time, and anything but its `collect` is refused until its answer was collected.
    let active: { id: string; op: string } | null = null;
    let slow = false;
    const handled: string[] = [];
    vi.stubGlobal('endlessAssistantRequest', async (frame: string) => {
      const { id, op, args } = JSON.parse(frame);
      const answer = (request: { id: string; op: string }) => {
        handled.push(request.op);
        const target = { kind: 'sql', workspace: 'w', document: 'doc' };
        return JSON.stringify({ id: request.id, events: request.op === 'open' ? [{ session: 'late', seq: 1, type: 'session.opened', provider: 'codex', target }] : [],
          ...(request.op === 'providers' && { providers: [] }) });
      };
      if (active) {
        if (op !== 'collect' || id !== active.id) return JSON.stringify({ id, error: 'request_busy' });
        if (slow) return JSON.stringify({ id, pending: true });
        const finished = active;
        active = null;
        return answer(finished);
      }
      if (op !== 'defer') return answer({ id, op });
      active = { id, op: args.op };
      return JSON.stringify({ id, pending: true });
    });
    try {
      const client = new AssistantClient();
      const target = { kind: 'sql', workspace: 'w', document: 'doc' } as const;
      slow = true;
      const opening = client.request('open', { provider: 'codex', target }).then(() => 'opened', (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await opening).toBe('provider_timeout');
      const poll = client.request('poll', { session: 'other', target }).then(reply => reply.events, (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(handled).toEqual([]);
      slow = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await poll).toEqual([]);
      expect(handled).toEqual(['open', 'close', 'poll']);
      const check = client.availability();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await check).toMatchObject({ message: null });
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  it('opens the next session after a slow one nobody waits for was closed, however long that takes', async () => {
    vi.useFakeTimers();
    const handled: string[] = [];
    let opened = 0;
    const exchange = async (frame: string) => {
      const { id, op, args } = JSON.parse(frame);
      if (op === 'open' && opened === 0) await new Promise(resolve => setTimeout(resolve, 20_000));
      handled.push(op === 'close' ? `close ${args.session}` : op);
      return JSON.stringify({ id, events: op === 'open'
        ? [{ type: 'session.opened', seq: 1, session: `s${++opened}`, provider: args.provider, target: args.target }] : [] });
    };
    try {
      const client = new AssistantClient(() => exchange);
      const binding: TargetBinding = { target: { kind: 'sql', workspace: 'w', document: 'doc' }, revision: () => 0, subscribe: () => () => undefined };
      let wanted = true;
      const abandoned = client.open('codex', binding, {}, () => wanted).catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(1_000);
      wanted = false;
      // Longer than a request may wait in the queue.
      const next = client.open('codex', binding).then(() => 'opened', (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await abandoned).toBe('Assistant request withdrawn.');
      expect(await next).toBe('opened');
      expect(handled).toEqual(['open', 'close s1', 'open']);
    } finally { vi.useRealTimers(); }
  });

  it('gives up a helper operation that never ends, so that other conversations go on', async () => {
    vi.useFakeTimers();
    const collected: number[] = [];
    vi.stubGlobal('endlessAssistantRequest', async (frame: string) => {
      const { id, op } = JSON.parse(frame);
      if (op === 'poll') return JSON.stringify({ id, events: [] });
      if (op === 'collect') collected.push(performance.now());
      return JSON.stringify({ id, pending: true });
    });
    try {
      const client = new AssistantClient();
      const target = { kind: 'sql', workspace: 'w', document: 'doc' } as const;
      const start = client.request('start', { session: 'stuck', target, revision: 0, prompt: 'Hello' }).catch((error: Error) => error.message);
      let polled: unknown = null;
      void client.request('poll', { session: 'other', target }).then(reply => { polled = reply.events; });
      await vi.advanceTimersByTimeAsync(31_000);
      // The affected conversation hears it first.
      expect(await start).toBe('provider_timeout');
      expect(polled).toBeNull();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(polled).toEqual([]);
      const last = collected.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(collected).toHaveLength(last);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  it('goes on when the helper dies while a late answer is awaited', async () => {
    vi.useFakeTimers();
    let dead = false;
    vi.stubGlobal('endlessAssistantRequest', async (frame: string) => {
      const { id, op } = JSON.parse(frame);
      if (op === 'poll') return JSON.stringify({ id, events: [] });
      if (dead) throw new Error('Assistant host timed out.');
      return JSON.stringify({ id, pending: true });
    });
    try {
      const client = new AssistantClient();
      const models = client.models('claude').catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await models).toBe('provider_timeout');
      dead = true;
      const poll = client.request('poll', { session: 's', target: { kind: 'sql', workspace: 'w', document: 'doc' } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await poll).events).toEqual([]);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  it('treats a turn that ended while its cancel was queued as ended', async () => {
    const client = new AssistantClient(() => async frame => {
      const { id, op } = JSON.parse(frame);
      if (op === 'open') return JSON.stringify({ id, events: [events[0]] });
      if (op === 'start') return JSON.stringify({ id, events: [events[1]] });
      if (op === 'poll') return JSON.stringify({ id, events: [{ ...events[1], seq: 3, type: 'turn.completed', status: 'completed' }] });
      return JSON.stringify({ id, error: 'unknown_turn' });
    });
    const session = await client.open('fixture', { target: { kind: 'sql', workspace: 'w', document: 'doc' }, revision: () => 0, subscribe: () => () => undefined });
    await session.start('Hello');
    const [, cancelled] = await Promise.all([session.poll(), session.cancel()]);
    expect(cancelled).toEqual([]);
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
