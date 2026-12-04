import { isReadTool, parseChange, type JsonObject, type ProposalChange, type ReadTool } from './tools';

export type Provider = 'codex' | 'claude' | 'fixture';
export interface Target { kind: 'sql' | 'console' | 'model'; workspace: string; document: string }
export interface TargetBinding {
  target: Target;
  /** Null once the owning workspace or document has closed. */
  revision(): number | null;
  subscribe(listener: () => void): () => void;
}
/** How the page settled a proposal: applied, declined, outdated by an edit, or impossible to apply (with the reason). */
export type Decision = 'accept' | 'reject' | 'stale' | 'invalid';
export const providerLabels = {
  ready: 'Ready', unavailable: 'Unavailable', signed_out: 'Sign in with ChatGPT',
  missing_runtime: 'Install the Codex CLI, then check again.', incompatible_runtime: 'Update the Codex CLI to 0.173.0 or newer.',
  unsupported_account: 'Sign in with a ChatGPT subscription.', quota_reached: 'Subscription limit reached. Retry after your limit resets.',
  login_failed: 'ChatGPT sign-in did not finish. Sign in again.',
  unsafe_configuration: 'Codex could not isolate the editor tools. Check the Endless Editor Codex configuration.',
  claude_missing: 'Install the Claude Code CLI, then check again.',
  claude_incompatible: 'Update Claude Code to 2.1.334 or newer.',
  claude_pty_missing: 'Set ENDLESS_ASSISTANT_PYTHON to a Python environment with the backend requirements installed.',
};
export interface ProviderInfo { id: Provider; state: keyof typeof providerLabels }
export interface SessionArgs { session: string; target: Target }
export interface Commands {
  providers: Record<string, never>;
  signIn: { provider: Provider };
  open: { provider: Provider; target: Target; revision?: number };
  terminalInput: SessionArgs & { text: string };
  terminalResize: SessionArgs & { cols: number; rows: number };
  start: SessionArgs & { revision: number; prompt: string };
  cancel: SessionArgs & { turn: string };
  close: SessionArgs;
  poll: SessionArgs;
  /** `revision` is the target revision the result was read at; later proposals are checked against it. */
  toolResult: SessionArgs & { turn: string; call: string; revision: number; result: JsonObject };
  resolve: SessionArgs & { turn: string; proposal: string; decision: Decision; revision: number; detail: string };
}
type EventBody =
  | { type: 'terminal.output'; text: string }
  | { type: 'session.opened'; target: Target; provider: Provider }
  | { type: 'turn.started'; turn: string }
  | { type: 'text.delta'; turn: string; text: string }
  | { type: 'tool.answered'; turn: string; call: string }
  | { type: 'tool.request'; turn: string; call: string; tool: ReadTool; revision: number; input: JsonObject }
  | { type: 'proposal'; turn: string; proposal: string; revision: number; change: ProposalChange }
  | { type: 'proposal.resolved'; turn: string; proposal: string; outcome: Decision }
  | { type: 'turn.completed'; turn: string; status: 'completed' | 'cancelled' | 'failed'; reason?: 'quota_reached' | 'provider_failed' }
  | { type: 'session.closed' };
export type AgentEvent = EventBody & { session: string; seq: number };
export interface Reply { id: string; events: AgentEvent[]; providers?: ProviderInfo[] }

const decisions: readonly unknown[] = ['accept', 'reject', 'stale', 'invalid'] satisfies Decision[];
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const id = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const provider = (v: unknown) => v === 'codex' || v === 'claude' || v === 'fixture';
const target = (v: unknown) => record(v) && (v.kind === 'sql' || v.kind === 'model' || v.kind === 'console') && id(v.workspace) && id(v.document);
export const sameTarget = (a: Target, b: Target) => a.kind === b.kind && a.workspace === b.workspace && a.document === b.document;

function event(v: unknown): v is AgentEvent {
  if (!record(v) || !id(v.session) || !count(v.seq) || !v.seq) return false;
  if (v.type === 'session.opened') return target(v.target) && provider(v.provider);
  if (v.type === 'session.closed') return true;
  if (v.type === 'terminal.output') return typeof v.text === 'string' && v.text.length <= 8192;
  if (!id(v.turn)) return false;
  switch (v.type) {
    case 'turn.started': return true;
    case 'text.delta': return typeof v.text === 'string' && v.text.length <= 4096;
    case 'tool.answered': return id(v.call);
    case 'tool.request': return id(v.call) && isReadTool(v.tool) && count(v.revision) && record(v.input);
    case 'proposal': return id(v.proposal) && count(v.revision) && parseChange(v.tool, v.change) !== null;
    case 'proposal.resolved': return id(v.proposal) && decisions.includes(v.outcome);
    case 'turn.completed': return v.status === 'completed' || v.status === 'cancelled' ||
      (v.status === 'failed' && (v.reason === 'quota_reached' || v.reason === 'provider_failed'));
    default: return false;
  }
}

export function parseReply(line: string, requestId: string): Reply {
  if (line.length > 65536) throw new Error('Invalid assistant frame.');
  const value: unknown = JSON.parse(line);
  if (!record(value) || value.id !== requestId) throw new Error('Unmatched assistant response.');
  if (typeof value.error === 'string') throw new Error(value.error);
  if (!Array.isArray(value.events) || value.events.length > 16 || !value.events.every(event)) throw new Error('Invalid assistant events.');
  if (value.providers !== undefined && (!Array.isArray(value.providers) || !value.providers.every(
    p => record(p) && provider(p.id) && typeof p.state === 'string' && Object.hasOwn(providerLabels, p.state)))) throw new Error('Invalid provider status.');
  // A proposal arrives as its tool's raw input; consumers get the typed change.
  const events = value.events.map(e => e.type === 'proposal' ? { ...e, change: parseChange((e as { tool?: unknown }).tool, e.change)! } : e);
  return { id: requestId, events, providers: value.providers as ProviderInfo[] | undefined };
}

/** Once a gap is detected, subsequent tool events cannot be acted on. */
export class SessionStream {
  private sequence = 0;
  private broken = false;
  private closed = false;
  turn: string | null = null;
  call: string | null = null;
  proposal: string | null = null;

  constructor(readonly session: string) {}

  receive(e: AgentEvent): boolean {
    if (e.session !== this.session || this.broken) throw new Error('Invalid assistant session.');
    if (e.seq <= this.sequence) return false;
    if (this.closed || e.seq !== this.sequence + 1 || !this.advance(e)) {
      this.broken = true;
      throw new Error('Assistant session out of sync.');
    }
    this.sequence = e.seq;
    return true;
  }

  private advance(e: AgentEvent): boolean {
    if (!this.sequence || e.type === 'session.opened') return !this.sequence && e.type === 'session.opened';
    if (e.type === 'session.closed') { this.closed = true; return !this.turn; }
    if (e.type === 'terminal.output') return true;
    if (e.type === 'turn.started') {
      if (this.turn) return false;
      this.turn = e.turn;
      return true;
    }
    if (e.turn !== this.turn) return false;
    switch (e.type) {
      case 'text.delta': return true;
      case 'tool.answered':
        if (e.call !== this.call) return false;
        this.call = null;
        return true;
      case 'tool.request':
        if (this.call || this.proposal) return false;
        this.call = e.call;
        return true;
      case 'proposal':
        if (this.proposal) return false;
        this.call = null;
        this.proposal = e.proposal;
        return true;
      case 'proposal.resolved':
        if (this.proposal !== e.proposal) return false;
        this.proposal = null;
        return true;
      case 'turn.completed':
        if (e.status === 'completed' && (this.proposal || this.call)) return false;
        this.turn = this.call = this.proposal = null;
        return true;
    }
  }
}
