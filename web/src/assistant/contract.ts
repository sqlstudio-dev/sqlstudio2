import { isDatabaseTool, isReadTool, parseChange, type DatabaseTool, type JsonObject, type ProposalChange, type ReadTool } from './tools';

export type Provider = 'codex' | 'claude' | 'fixture';
export interface Target { kind: 'sql' | 'console' | 'model'; workspace: string; document: string }
export interface TargetBinding {
  target: Target;
  /** Changes with every edit of the bound document, or move to another one, and never repeats. Null once the owning workspace has closed. */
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
  claude_models_unavailable: 'Claude Code did not list its models.',
  claude_signed_out: 'Sign in to Claude Code with your Claude account.',
};
/** Why a turn failed, as the helper reports it. */
export const failureReasons = ['quota_reached', 'provider_failed', 'signed_out', 'bad_model', 'claude_signed_out', 'claude_billing', 'claude_overloaded', 'claude_max_turns'] as const;
export type FailureReason = typeof failureReasons[number];
export interface ProviderInfo { id: Provider; state: keyof typeof providerLabels }
export interface SessionArgs { session: string; target: Target }
/** A model the provider offers the signed-in account, as the provider reports it (Codex model/list, Claude Code initialize). */
export interface ModelInfo { id: string; name: string; description?: string; efforts?: string[]; defaultEffort?: string; isDefault?: boolean }
/** The composer's model and reasoning effort; an empty choice lets the provider decide. */
export interface ModelChoice { model?: string; effort?: string }
export const isModelId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/.test(v);
export const isEffort = (v: unknown): v is string => typeof v === 'string' && /^[a-z]{1,20}$/.test(v);
export interface Commands {
  providers: Record<string, never>;
  signIn: { provider: Provider };
  open: { provider: Provider; target: Target; revision?: number } & ModelChoice;
  models: { provider: Provider };
  start: SessionArgs & { revision: number; prompt: string } & ModelChoice;
  cancel: SessionArgs & { turn: string };
  close: SessionArgs;
  poll: SessionArgs;
  /** Only document reads update the revision later proposals are checked against. */
  toolResult: SessionArgs & { turn: string; call: string; revision: number; result: JsonObject };
  claimProposal: SessionArgs & { turn: string; proposal: string };
  resolve: SessionArgs & { turn: string; proposal: string; decision: Decision; revision: number; detail: string };
}
type EventBody =
  | { type: 'session.opened'; target: Target; provider: Provider }
  | { type: 'turn.started'; turn: string }
  | { type: 'text.delta'; turn: string; text: string }
  | { type: 'tool.answered'; turn: string; call: string }
  | { type: 'tool.expired'; turn: string; call: string }
  | { type: 'tool.request'; turn: string; call: string; tool: ReadTool | DatabaseTool; revision: number; input: JsonObject; expiresAt?: number }
  | { type: 'proposal'; turn: string; proposal: string; revision: number; change: ProposalChange }
  | { type: 'proposal.expired'; turn: string; proposal: string }
  | { type: 'proposal.claimed'; turn: string; proposal: string; expiresAt: number }
  | { type: 'proposal.resolved'; turn: string; proposal: string; outcome: Decision }
  | { type: 'turn.completed'; turn: string; status: 'completed' | 'cancelled' | 'failed'; reason?: FailureReason }
  | { type: 'session.closed' };
export type AgentEvent = EventBody & { session: string; seq: number };
export interface Reply { id: string; events: AgentEvent[]; providers?: ProviderInfo[]; models?: ModelInfo[] }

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
  if (!id(v.turn)) return false;
  switch (v.type) {
    case 'turn.started': return true;
    case 'text.delta': return typeof v.text === 'string' && v.text.length <= 4096;
    case 'tool.expired': case 'tool.answered': return id(v.call);
    case 'tool.request': return id(v.call) && isReadTool(v.tool) && count(v.revision) && record(v.input)
      && (v.expiresAt === undefined || count(v.expiresAt));
    case 'proposal': return id(v.proposal) && count(v.revision) && parseChange(v.tool, v.change) !== null;
    case 'proposal.expired': return id(v.proposal);
    case 'proposal.claimed': return id(v.proposal) && count(v.expiresAt);
    case 'proposal.resolved': return id(v.proposal) && decisions.includes(v.outcome);
    case 'turn.completed': return v.status === 'completed' || v.status === 'cancelled' ||
      (v.status === 'failed' && (failureReasons as readonly unknown[]).includes(v.reason));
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
  return { id: requestId, events, providers: value.providers as ProviderInfo[] | undefined, ...(value.models !== undefined && { models: parseModels(value.models) }) };
}

/** The well-formed entries of a model list, at most 64; anything else is dropped rather than shown. */
export function parseModels(value: unknown): ModelInfo[] {
  if (!Array.isArray(value)) throw new Error('Invalid model list.');
  const text = (v: unknown, limit: number) => typeof v === 'string' && v.length <= limit;
  return value.filter(m => record(m) && isModelId(m.id) && text(m.name, 100) && (m.description === undefined || text(m.description, 200))
    && (m.efforts === undefined || Array.isArray(m.efforts) && m.efforts.length <= 10 && m.efforts.every(isEffort))
    && (m.defaultEffort === undefined || isEffort(m.defaultEffort)) && (m.isDefault === undefined || typeof m.isDefault === 'boolean'))
    .slice(0, 64).map(m => {
      const { id, name, description, efforts, defaultEffort, isDefault } = m as unknown as ModelInfo;
      return { id, name, ...(description && { description }), ...(efforts?.length && { efforts }),
        ...(defaultEffort && efforts?.includes(defaultEffort) && { defaultEffort }), ...(isDefault && { isDefault }) };
    });
}

/** Once a gap is detected, subsequent tool events cannot be acted on. */
export class SessionStream {
  private sequence = 0;
  private broken = false;
  private closed = false;
  turn: string | null = null;
  call: string | null = null;
  private databaseCall = false;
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
    if (e.type === 'turn.started') {
      if (this.turn) return false;
      this.turn = e.turn;
      return true;
    }
    if (e.turn !== this.turn) return false;
    switch (e.type) {
      case 'text.delta': return true;
      case 'tool.expired': case 'tool.answered':
        if (e.call !== this.call) return false;
        this.call = null;
        return true;
      case 'tool.request':
        if (this.call || this.proposal) return false;
        this.call = e.call;
        this.databaseCall = isDatabaseTool(e.tool);
        return true;
      case 'proposal':
        if (this.proposal) return false;
        this.call = null;
        this.proposal = e.proposal;
        return true;
      case 'proposal.claimed': return this.proposal === e.proposal;
      case 'proposal.expired': case 'proposal.resolved':
        if (this.proposal !== e.proposal) return false;
        this.proposal = null;
        return true;
      case 'turn.completed':
        if (e.status === 'completed' && (this.proposal || (this.call && !this.databaseCall))) return false;
        this.turn = this.call = this.proposal = null;
        return true;
    }
  }
}
