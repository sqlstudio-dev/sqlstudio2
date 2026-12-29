import { parseReply, sameTarget, SessionStream, type AgentEvent, type Commands, type Decision, type ModelChoice, type Provider, type Reply, type TargetBinding } from './contract';
import { toolLimits, type JsonObject } from './tools';

type Exchange = (frame: string) => Promise<string>;
type WindowsBridge = EventTarget & { postMessage(frame: string): void };
interface Desktop extends Window {
  chrome?: { webview?: WindowsBridge };
  webkit?: { messageHandlers?: { endlessAssistant?: { postMessage: Exchange } } };
  endlessAssistantRequest?: Exchange;
}
const channel = 'endless.assistant:';
/** Requests that give up after waiting 6 s in the queue. None belongs to an open conversation: one that failed there would end it. */
const expiring: ReadonlySet<keyof Commands> = new Set(['providers', 'models', 'signIn', 'open']);
const desktopRequired = 'Local agents require the desktop app.';
/** How long a request is waited for, and then how long its answer still holds the queue. The helper gives up a stuck operation after 45 s. */
const ANSWER_MS = 30_000;
const LATE_ANSWER_MS = 30_000;

/** The request was given up, but the helper may still work on it, and serves nobody else until its `answer` was collected. */
export class LateAnswer extends Error {
  constructor(readonly answer: Promise<string>) { super('provider_timeout'); }
}

async function desktopRequest(frame: string): Promise<string> {
  const exchange = nativeExchange(window);
  if (!exchange) throw new Error(desktopRequired);
  const { id, op, args } = JSON.parse(frame);
  if (!['providers', 'models', 'signIn', 'open', 'start', 'close', 'cancel'].includes(op)) return exchange(frame);
  const first = await exchange(JSON.stringify({ id, op: 'defer', args: { op, args } }));
  /** The answer; what `late` gives when it is still pending after `limit`. */
  const collect = async (reply: string, limit: number, late: () => Error): Promise<string> => {
    const deadline = performance.now() + limit;
    for (;;) {
      const body = JSON.parse(reply);
      if (body.id !== id || body.pending !== true) return reply;
      if (performance.now() > deadline) throw late();
      await new Promise(resolve => setTimeout(resolve, 100));
      reply = await exchange(JSON.stringify({ id, op: 'collect', args: {} }));
    }
  };
  // By its second limit the helper has dropped the operation, so the requests of the other conversations go on either way.
  return collect(first, ANSWER_MS, () => new LateAnswer(collect(JSON.stringify({ id, pending: true }), LATE_ANSWER_MS, () => new Error('provider_timeout'))));
}

function nativeExchange(host: Desktop): Exchange | undefined {
  if (host.endlessAssistantRequest) return host.endlessAssistantRequest;
  const handler = host.webkit?.messageHandlers?.endlessAssistant;
  if (handler) return frame => handler.postMessage(frame);
  const bridge = host.chrome?.webview;
  if (!bridge) return undefined;
  return frame => new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); bridge.removeEventListener('message', receive); };
    const receive = (message: Event) => {
      const data: unknown = (message as MessageEvent).data;
      if (typeof data !== 'string' || !data.startsWith(channel)) return;
      cleanup();
      resolve(data.slice(channel.length));
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error('Assistant host timed out.')); }, 6000);
    bridge.addEventListener('message', receive);
    try { bridge.postMessage(channel + frame); } catch (error) { cleanup(); reject(error); }
  });
}

/** The native pipe is serial; callers in different tabs may submit requests concurrently. */
export class AssistantClient {
  private tail = Promise.resolve();
  private pending = 0;
  /** Sessions being opened: whether anybody still waits for one, and when the queue has moved past it. */
  private readonly openings = new Set<{ wanted: () => boolean; passed: Promise<void> }>();
  constructor(private readonly exchange: () => Exchange | undefined = () => nativeExchange(window) && desktopRequest) {}

  /**
   * Sends one request when its turn comes. A session nobody waits for any more (`wanted`, or a late answer) is closed
   * before the next request goes out, so it never takes a place from a session opened after it. A function gives the
   * arguments at that moment, for what may not be sent later just because it could be when it was queued; null sends nothing.
   */
  async request<K extends keyof Commands>(op: K, args: Commands[K] | (() => Commands[K] | null), wanted: () => boolean = () => true): Promise<Reply> {
    const exchange = this.exchange();
    if (!exchange) throw new Error(desktopRequired);
    const control = op === 'close' || op === 'cancel';
    // Every open conversation (the helper allows 16) can poll and answer at once, beside the status requests.
    if (this.pending >= (control ? 80 : 48)) throw new Error('Assistant queue is full.');
    const id = crypto.randomUUID();
    const framed = (body: Commands[K]) => {
      const text = JSON.stringify({ id, op, args: body });
      if (new TextEncoder().encode(text).length > 65535) throw new Error('Assistant request too large.');
      return text;
    };
    const ready = typeof args === 'function' ? null : framed(args);
    this.pending++;
    const queued = performance.now();
    const run = this.tail.then(async () => {
      if (expiring.has(op) && performance.now() - queued > 6000) throw new Error('Assistant request expired in queue.');
      if (!wanted()) throw new Error('Assistant request withdrawn.');
      const now = typeof args === 'function' ? args() : null;
      const frame = now ? framed(now) : ready;
      if (frame === null) return { id, events: [] };
      const answer = await exchange(frame);
      if (!wanted()) { await closeUnowned(exchange, answer, id); throw new Error('Assistant request withdrawn.'); }
      return parseReply(answer, id);
    });
    // A late answer is waited for, because the helper serves nobody else before it was collected.
    this.tail = run.then(() => undefined, error => error instanceof LateAnswer
      ? error.answer.then(answer => closeUnowned(exchange, answer, id)).catch(() => undefined) : undefined);
    const opening = { wanted, passed: this.tail };
    if (op === 'open') {
      this.openings.add(opening);
      void opening.passed.then(() => { this.openings.delete(opening); });
    }
    try { return await run; } finally { this.pending--; }
  }

  async availability() {
    if (!this.exchange()) return { providers: [], message: desktopRequired };
    const { providers } = await this.request('providers', {});
    if (!providers) throw new Error('Missing provider status.');
    return { providers, message: null };
  }

  /** The models the provider offers the signed-in account. */
  async models(provider: Provider) {
    const { models } = await this.request('models', { provider });
    if (!models) throw new Error('Missing model list.');
    return models;
  }

  /**
   * Opens a session on the target, for as long as it is `wanted`. Claude Code starts with `choice`; both providers also
   * take it with each message.
   */
  async open(provider: Provider, binding: TargetBinding, choice: ModelChoice = {}, wanted: () => boolean = () => true) {
    // A session that opens for nobody goes first. Waiting for it here does not count as waiting in the queue.
    await Promise.all([...this.openings].filter(opening => !opening.wanted()).map(opening => opening.passed));
    const revision = binding.revision();
    if (revision === null) throw new Error('Document closed.');
    const { events } = await this.request('open', { provider, target: binding.target, ...(provider === 'claude' ? { revision, ...choice } : {}) },
      () => wanted() && binding.revision() !== null);
    const opened = events[0];
    if (events.length !== 1 || opened?.type !== 'session.opened' || opened.provider !== provider || !sameTarget(binding.target, opened.target))
      throw new Error('Unexpected assistant target.');
    return new BoundSession(this, binding, opened);
  }
}

/** Closes the session an unclaimed answer opened, if it did; called while the queue is still held. */
async function closeUnowned(exchange: Exchange, answer: string, id: string) {
  try {
    const opened = parseReply(answer, id).events[0];
    if (opened?.type !== 'session.opened') return;
    await exchange(JSON.stringify({ id: crypto.randomUUID(), op: 'close', args: { session: opened.session, target: opened.target } }));
  } catch (error) {
    // Nothing was opened, or the helper is gone with its sessions. A close that is late as well is still collected.
    if (error instanceof LateAnswer) await error.answer.catch(() => undefined);
  }
}

export class BoundSession {
  private readonly stream: SessionStream;
  readonly requiresProposalClaim: boolean;
  private readonly unsubscribe: () => void;
  private closing?: Promise<void>;
  private readonly args: Commands['close'];
  constructor(private readonly client: AssistantClient, private readonly binding: TargetBinding, opened: AgentEvent) {
    this.requiresProposalClaim = opened.type === 'session.opened' && opened.provider === 'claude';
    this.stream = new SessionStream(opened.session);
    this.stream.receive(opened);
    this.args = { session: opened.session, target: { ...binding.target } };
    this.unsubscribe = binding.subscribe(() => {
      if (binding.revision() === null) void this.close().catch(() => undefined);
    });
  }

  private revision() {
    const rev = this.binding.revision();
    if (rev === null || this.closing) throw new Error('Document closed.');
    return rev;
  }

  private replay(events: AgentEvent[]) { return events.filter(event => this.stream.receive(event)); }

  async start(prompt: string, choice: ModelChoice = {}) {
    return this.replay((await this.client.request('start', { ...this.args, prompt, revision: this.revision(), ...choice })).events);
  }
  async poll() {
    this.revision();
    return this.replay((await this.client.request('poll', this.args)).events);
  }
  pending(call: string) {
    return !this.closing && !!this.stream.turn && this.stream.call === call;
  }
  /**
   * Answers a read. Database responses preserve the last document revision. A function gives the result when it is about to
   * be sent, which can be long after this call; null withdraws the answer, and there are no events then.
   */
  async answer(call: string, revision: number, result: JsonObject | (() => JsonObject | null)) {
    this.revision();
    const { turn } = this.stream;
    if (call !== this.stream.call || !turn) throw new Error('Unknown assistant call.');
    const args = (body: JsonObject) => ({ ...this.args, turn, call, revision, result: body });
    return this.replay((await this.client.request('toolResult', typeof result !== 'function' ? args(result) : () => {
      const body = result();
      return body && args(body);
    })).events);
  }
  hasProposal(proposal: string) {
    return !this.closing && !!this.stream.turn && this.stream.proposal === proposal;
  }

  /** Claude's MCP endpoint can time out independently of polling. Reserve the edit before applying it. */
  async claimProposal(proposal: string) {
    if (!this.hasProposal(proposal) || !this.stream.turn) return false;
    const events = this.replay((await this.client.request('claimProposal', { ...this.args, turn: this.stream.turn, proposal })).events);
    // A suspended webview may resume after even the reserved reporting window.
    return this.hasProposal(proposal) && events.some(event =>
      event.type === 'proposal.claimed' && event.proposal === proposal && Date.now() < event.expiresAt);
  }

  /**
   * Reports how the page settled a proposal. An accepted proposal has already been applied at `revision`, the
   * revision it was made against; the document's current revision has moved past it.
   */
  async resolve(proposal: string, decision: Decision, revision: number, detail = '') {
    if (proposal !== this.stream.proposal || !this.stream.turn) throw new Error('Unknown proposal.');
    return this.replay((await this.client.request('resolve', { ...this.args, turn: this.stream.turn, proposal, decision, revision,
      detail: detail.slice(0, toolLimits.detailChars) })).events);
  }
  async cancel() {
    const { turn } = this.stream;
    if (!turn || this.closing) return [];
    try { return this.replay((await this.client.request('cancel', { ...this.args, turn })).events); }
    catch (error) {
      // The turn ended by itself while the request waited in the queue.
      if (this.stream.turn !== turn) return [];
      throw error;
    }
  }
  close() {
    if (!this.closing) {
      this.unsubscribe();
      this.closing = this.client.request('close', this.args).then(({ events }) => { this.replay(events); });
    }
    return this.closing;
  }
}

export const assistantClient = new AssistantClient();
