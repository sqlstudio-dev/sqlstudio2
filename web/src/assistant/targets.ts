import type { BoundSession } from './client';
import type { TargetBinding } from './contract';
import type { ModelIssue } from '../models/modeling';
import type { ConnectionProfile } from '../models/sql';
import type { SqlDialect } from '../sql/dialects';
import type { ModelChangeItem } from '../modeling/modelProposal';
import { encodedSize, toolLimits, type JsonObject, type ProposalChange, type ReadTool } from './tools';

/** What the user reviews before a proposal changes anything. */
export type Review =
  | { kind: 'sql-edit'; before: string; after: string }
  | { kind: 'new-query'; title: string; sql: string }
  | { kind: 'console-input'; before: string; after: string }
  | { kind: 'model'; items: ModelChangeItem[]; issues: ModelIssue[]; warnings: string[]; script: string };

/** Why a proposal can no longer be applied. */
export interface Outdated { decision: 'stale' | 'invalid'; detail: string }
/** `held`: nothing was changed and the proposal still applies, but only by taking the user to the change. */
export type Applied = { ok: true; message: string } | ({ ok: false } & (Outdated | { decision: 'held'; detail: string }));

/** A proposal checked against the bound target: ready to apply after review, outdated, or impossible to apply. */
export type Prepared =
  | { status: 'ready'; review: Review; /** Null while the proposal still applies; `apply` checks it again. */ outdated: () => Outdated | null;
      /** Why it cannot be applied now without taking the user to the change, or null; `apply` checks it again. */
      held?: () => string | null;
      /**
       * `focus`: the user may be taken to the change. `show`: they are waiting for the answer, so a new query may come into
       * view, but the keyboard stays. Otherwise what they see, and where they type, stays as it is.
       */
      apply: (options?: { focus: boolean; show?: boolean }) => Applied }
  | { status: 'stale'; detail: string }
  | { status: 'invalid'; detail: string; review?: Review };

/**
 * What the user can do with SQL from a reply. These local edits never go through the agent tool protocol and never run
 * SQL. A query conversation adds to the query its workspace shows, which may be another one than the turn's.
 */
export type ReplySql = { dialect: SqlDialect['id']; engine: string; apply(sql: string): boolean | 'unfinished' } & (
  | { kind: 'console-input' }
  | { kind: 'append-query'; /** The title of the query `apply` adds to, or null when none is shown. */ destination(): string | null; openNew(sql: string): boolean }
);

/**
 * One editor target an agent session is bound to. Reads share only context relevant to the target; proposals are
 * prepared (checked, previewed, validated) without side effects, and `apply` commits one through the editor's own
 * commands as a single undoable change. Whether the agent knows the content it wants to change is not for the target to
 * decide (see DocumentGrant). Database calls are handled separately from context reads.
 */
export interface AgentTarget {
  binding: TargetBinding;
  /**
   * SQL Editor only: makes the query shown now the document of the turn about to start and returns its title, or null
   * when no query is shown. Reads and edits keep to that query until the next pin, whichever query is shown meanwhile.
   */
  pin?(): string | null;
  replySql?: ReplySql;
  /** What reads share automatically, for the user to see. */
  shares: string;
  /** Page only. Never include the connection in the helper binding or a tool response. */
  connection?(): ConnectionProfile | null;
  /** Page only. The tab's current default schema. Null means none selected, undefined means unknown after a switch. */
  defaultSchema?(): string | null | undefined;
  read(tool: ReadTool, signal: AbortSignal): Promise<JsonObject>;
  prepare(change: ProposalChange, revision: number, signal: AbortSignal): Promise<Prepared>;
  /** Why no read could make this change possible any more, or null. It is the reason to give before a missing read. */
  closed?(change: ProposalChange): Outdated | null;
  /** SQL Editor only: the error that answers a document read once the pinned query is closed, also a read already made. */
  closedRead?(): ReadError | null;
  /** Console only: whether reads include a bounded sample of the last result's rows. Off unless the user turns it on. */
  sample?: { get(): boolean; set(share: boolean): void };
}

/** The read that shares what each proposal changes. A new query changes nothing that exists, so it needs none. */
const readBefore: Record<ProposalChange['tool'], ReadTool | null> = {
  propose_sql_edit: 'read_sql_context', propose_console_input: 'read_console_context', propose_model_changes: 'read_model', propose_new_query: null,
};
const documentReads: ReadonlySet<ReadTool | null> = new Set(Object.values(readBefore));

/**
 * The one rule for changing a document: a proposal that changes existing content applies only if its own session has
 * received that content, in a document read, at the revision the proposal is made against. Starting a read withdraws what
 * was granted before and only its delivery grants again, so a read that failed, was refused or came too late leaves
 * nothing to change. Other reads neither grant nor withdraw, and a new session starts with nothing.
 */
export class DocumentGrant {
  private held: { session: BoundSession; revision: number } | null = null;

  /** A read starts; call the returned function once its result, read at `revision`, has reached the agent. */
  reading(session: BoundSession, tool: ReadTool): (revision: number) => void {
    if (!documentReads.has(tool)) return () => undefined;
    this.held = null;
    return revision => { this.held = { session, revision }; };
  }

  /** Why the session may not make this change, or null. */
  refusal(session: BoundSession, change: ProposalChange, revision: number): Outdated | null {
    const tool = readBefore[change.tool];
    if (!tool) return null;
    if (this.held?.session !== session) return { decision: 'invalid', detail: `Call ${tool} first; a proposal can only change what that read has shared.` };
    return this.held.revision === revision ? null : { decision: 'stale', detail: `The document changed after it was read. Call ${tool} again.` };
  }
}

export class ReadError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/**
 * Reads context for a tool call: the result, and the revision it was read at. Failures become a structured error the
 * agent can act on; a result that would not fit the bridge is refused rather than cut mid-structure.
 */
export async function readContext(target: AgentTarget, tool: ReadTool, signal: AbortSignal, attempt = 0): Promise<{ revision: number; result: JsonObject }> {
  const revision = target.binding.revision();
  if (revision === null) return { revision: 0, result: { error: 'document_closed', message: 'The editor target was closed.' } };
  try {
    const result = await target.read(tool, signal);
    // An edit landed while reading: read again so the result and its revision agree.
    if (target.binding.revision() !== revision && attempt < 2) return readContext(target, tool, signal, attempt + 1);
    if (target.binding.revision() !== revision) return { revision, result: { error: 'busy', message: 'The document keeps changing. Try again.' } };
    return encodedSize(result) > toolLimits.resultBytes
      ? { revision, result: { error: 'too_large', message: 'The context is too large to share.' } }
      : { revision, result };
  } catch (error) {
    if (error instanceof ReadError) return { revision, result: { error: error.code, message: error.message } };
    if (signal.aborted) throw error;
    return { revision, result: { error: 'read_failed', message: 'The editor could not read this context.' } };
  }
}

/** A string shortened to `limit` characters, with a marker, so agents can tell it was cut. */
export const bounded = (text: string, limit: number) => text.length <= limit ? text : `${text.slice(0, limit)}… [${text.length - limit} more characters]`;
