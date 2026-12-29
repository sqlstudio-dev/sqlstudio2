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
export type Applied = { ok: true; message: string } | ({ ok: false } & Outdated);

/** A proposal checked against the bound target: ready to apply after review, outdated, or impossible to apply. */
export type Prepared =
  | { status: 'ready'; review: Review; /** Null while the proposal still applies; `apply` checks it again. */ outdated: () => Outdated | null;
      apply: (options?: { focus: boolean }) => Applied }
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
 * commands as a single undoable change. Database calls are handled separately from context reads.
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
  /**
   * SQL Editor only: the agent received the result of the last read. Edits may replace only SQL it was shown, so a read
   * that failed, was refused or came too late leaves nothing to edit.
   */
  delivered?(): void;
  prepare(change: ProposalChange, revision: number, signal: AbortSignal): Promise<Prepared>;
  /** Console only: whether reads include a bounded sample of the last result's rows. Off unless the user turns it on. */
  sample?: { get(): boolean; set(share: boolean): void };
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
