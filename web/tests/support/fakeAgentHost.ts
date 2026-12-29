import { vi } from 'vitest';

type Body = Record<string, unknown>;
export interface HostRequest { op: string; args: Record<string, unknown>; session?: string; provider?: string }
interface FakeSession { id: string; provider: string; target: unknown; seq: number; steps: Body[][]; closed: boolean }

/**
 * A scripted desktop assistant helper behind the real bridge protocol (defer/collect), holding any number of Codex and
 * Claude sessions at once. Each session plays its own script of poll results; every request is recorded with the
 * session and provider it addressed, so tests can tell the conversations apart.
 */
export class FakeAgentHost {
  readonly requests: HostRequest[] = [];
  private readonly sessions = new Map<string, FakeSession>();
  private readonly scripts: Record<string, Body[][][]> = { codex: [], claude: [] };
  private deferred?: { id: string; op: string; args: Record<string, unknown> };
  /** Errors the helper answers the next `toolResult` requests with, leaving their calls open. */
  readonly refusedResults: string[] = [];
  expireOn?: 'claimProposal' | 'resolve';
  claimDeadline?: number;
  /** Runs while the next claim is on its way back, before its reply is delivered. */
  duringClaim?: () => Promise<void>;
  /** Runs while the next outcome is on its way to the helper. */
  duringResolve?: () => Promise<void>;
  /** Deferred operations (such as `open`) that stay pending until they are removed from here. */
  readonly held = new Set<string>();
  /** How many sessions may be open at once, as the real helper has a limit. */
  capacity = Infinity;
  /** How many of the next `poll` requests fail, as when the helper is gone. */
  lostPolls = 0;
  /** The next read results reach the helper after it gave up on their calls. */
  lateResults = 0;
  /** How many of the next `resolve` requests are lost before they reach the helper. */
  lostOutcomes = 0;
  providers = [{ id: 'codex', state: 'ready' }, { id: 'claude', state: 'ready' }];
  /** What `models` answers per provider; a missing entry fails the request, as a provider that lists nothing. */
  models: Record<string, Body[]> = {
    codex: [{ id: 'gpt-a', name: 'GPT A', description: 'Default', efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true }, { id: 'gpt-b', name: 'GPT B' }],
    claude: [{ id: 'default', name: 'Default (recommended)', efforts: ['low', 'high'], isDefault: true }, { id: 'sonnet', name: 'Sonnet', efforts: ['low', 'high'] }],
  };

  /** Queues the poll script of the next session opened with `provider`. */
  script(provider: 'codex' | 'claude', steps: Body[][]) { this.scripts[provider].push(steps); return this; }
  /** Adds poll results to an open session's script. */
  push(session: string, ...steps: Body[][]) { this.sessions.get(session)!.steps.push(...steps); }
  sessionIds(provider: string) { return [...this.sessions.values()].filter(item => item.provider === provider).map(item => item.id); }
  calls(op: string, provider?: string) { return this.requests.filter(item => item.op === op && (!provider || item.provider === provider)); }

  /** The deferred operation the helper works on now. */
  get working() { return this.deferred?.op; }

  install() {
    vi.stubGlobal('endlessAssistantRequest', async (frame: string) => {
      const { op } = JSON.parse(frame);
      if (op === 'resolve' && this.lostOutcomes > 0) { this.lostOutcomes--; throw new Error('Assistant host timed out.'); }
      if (op === 'poll' && this.lostPolls > 0) { this.lostPolls--; throw new Error('Assistant host timed out.'); }
      if (op === 'resolve' && this.duringResolve) { const wait = this.duringResolve; this.duringResolve = undefined; await wait(); }
      const reply = this.exchange(frame);
      if (op === 'claimProposal' && this.duringClaim) { const wait = this.duringClaim; this.duringClaim = undefined; await wait(); }
      return reply;
    });
    return this;
  }

  private exchange(frame: string): string {
    let request = JSON.parse(frame);
    if (request.op === 'defer') { this.deferred = { ...request.args, id: request.id }; return JSON.stringify({ id: request.id, pending: true }); }
    if (request.op === 'collect' && this.held.has(this.deferred!.op)) return JSON.stringify({ id: request.id, pending: true });
    if (request.op === 'collect') { request = this.deferred; this.deferred = undefined; }
    const { id, op, args } = request as { id: string; op: string; args: Record<string, unknown> };
    if (op === 'signIn') { this.requests.push({ op, args, provider: String(args.provider) }); return JSON.stringify({ id, events: [] }); }
    if (op === 'providers') { this.requests.push({ op, args }); return JSON.stringify({ id, events: [], providers: this.providers }); }
    if (op === 'models') {
      this.requests.push({ op, args, provider: String(args.provider) });
      const models = this.models[String(args.provider)];
      return JSON.stringify(models ? { id, events: [], models } : { id, error: 'claude_models_unavailable' });
    }
    if (op === 'open') {
      const provider = String(args.provider);
      if ([...this.sessions.values()].filter(item => !item.closed).length >= this.capacity) {
        this.requests.push({ op: 'refused open', args, provider });
        return JSON.stringify({ id, error: 'session_limit' });
      }
      const session: FakeSession = { id: `${provider}${this.sessions.size + 1}`, provider, target: args.target, seq: 0, steps: this.scripts[provider].shift() ?? [], closed: false };
      this.sessions.set(session.id, session);
      this.requests.push({ op, args, session: session.id, provider });
      return this.reply(id, session, [{ type: 'session.opened', target: args.target, provider }]);
    }
    const session = this.sessions.get(String(args.session));
    if (!session || session.closed) return JSON.stringify({ id, error: 'unknown_session' });
    this.requests.push({ op, args, session: session.id, provider: session.provider });
    const refused = op === 'toolResult' ? this.refusedResults.shift() : undefined;
    if (refused) return JSON.stringify({ id, error: refused });
    if (op === this.expireOn) {
      this.expireOn = undefined;
      return this.reply(id, session, [{ type: 'proposal.expired', turn: args.turn, proposal: args.proposal }]);
    }
    switch (op) {
      case 'claimProposal': return this.reply(id, session, [{ type: 'proposal.claimed', turn: args.turn, proposal: args.proposal, expiresAt: this.claimDeadline ?? Date.now() + 30000 }]);
      case 'start': return this.reply(id, session, [{ type: 'turn.started', turn: 't' }]);
      case 'poll': return this.reply(id, session, session.steps.shift() ?? []);
      case 'toolResult':
        if (this.lateResults > 0) { this.lateResults--; return this.reply(id, session, [{ type: 'tool.expired', turn: args.turn, call: args.call }]); }
        return this.reply(id, session, [{ type: 'tool.answered', turn: args.turn, call: args.call }]);
      case 'resolve': return this.reply(id, session, [{ type: 'proposal.resolved', turn: args.turn, proposal: args.proposal, outcome: args.decision }]);
      case 'cancel': return this.reply(id, session, [{ type: 'turn.completed', turn: args.turn, status: 'cancelled' }]);
      case 'close': session.closed = true; return this.reply(id, session, [{ type: 'session.closed' }]);
      default: throw new Error(`Unexpected ${op}`);
    }
  }

  private reply(id: string, session: FakeSession, events: Body[]) {
    return JSON.stringify({ id, events: events.map(body => ({ session: session.id, seq: ++session.seq, ...body })) });
  }
}

export const sqlEdit = (turn: string, proposal: string, revision: number, replacement: string): Body =>
  ({ type: 'proposal', turn, proposal, tool: 'propose_sql_edit', revision, change: { summary: `Rewrite as ${replacement}`, replacement } });
export const read = (turn: string, call: string, revision: number, tool = 'read_sql_context'): Body =>
  ({ type: 'tool.request', turn, call, tool, revision, input: {} });
/** The read a console proposal needs before it. */
export const consoleRead = (revision = 0, call = 'c') => read('t', call, revision, 'read_console_context');
