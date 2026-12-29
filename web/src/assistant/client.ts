import { parseReply, sameTarget, SessionStream, type AgentEvent, type Commands, type Decision, type ModelChoice, type Provider, type TargetBinding } from './contract';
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

/** The request was given up, but the helper still works on it and serves nobody else until its `answer` is collected. */
export class LateAnswer extends Error {
  constructor(readonly answer: Promise<string>) { super('Codex request timed out.'); }
}

async function desktopRequest(frame: string): Promise<string> {
  const exchange = nativeExchange(window);
  if (!exchange) throw new Error(desktopRequired);
  const { id, op, args } = JSON.parse(frame);
  if (!['providers', 'models', 'signIn', 'open', 'start', 'close', 'cancel'].includes(op)) return exchange(frame);
  const first = await exchange(JSON.stringify({ id, op: 'defer', args: { op, args } }));
  /** The answer, or null when it is still pending at `deadline`. */
  const collect = async (reply: string, deadline: number): Promise<string | null> => {
    for (;;) {
      const body = JSON.parse(reply);
      if (body.id !== id || body.pending !== true) return reply;
      if (performance.now() > deadline) return null;
      await new Promise(resolve => setTimeout(resolve, 100));
      reply = await exchange(JSON.stringify({ id, op: 'collect', args: {} }));
    }
  };
  const answer = await collect(first, performance.now() + 30000);
  // Every helper operation has its own time limit, so the late answer does come, or the exchange fails.
  if (answer === null) throw new LateAnswer(collect(JSON.stringify({ id, pending: true }), Infinity) as Promise<string>);
  return answer;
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
  constructor(private readonly exchange: () => Exchange | undefined = () => nativeExchange(window) && desktopRequest) {}

  async request<K extends keyof Commands>(op: K, args: Commands[K]) {
    const exchange = this.exchange();
    if (!exchange) throw new Error(desktopRequired);
    const control = op === 'close' || op === 'cancel';
    // Every open conversation (the helper allows 16) can poll and answer at once, beside the status requests.
    if (this.pending >= (control ? 80 : 48)) throw new Error('Assistant queue is full.');
    const id = crypto.randomUUID();
    const frame = JSON.stringify({ id, op, args });
    if (new TextEncoder().encode(frame).length > 65535) throw new Error('Assistant request too large.');
    this.pending++;
    const queued = performance.now();
    const run = this.tail.then(async () => {
      if (expiring.has(op) && performance.now() - queued > 6000) throw new Error('Assistant request expired in queue.');
      return parseReply(await exchange(frame), id);
    });
    this.tail = run.then(() => undefined, error => error instanceof LateAnswer ? this.drain(error, id) : undefined);
    try { return await run; } finally { this.pending--; }
  }

  /** Waits for an answer nobody expects any more before the next request goes out. A session it opened has no owner, so it is closed. */
  private async drain(late: LateAnswer, id: string) {
    try {
      const opened = parseReply(await late.answer, id).events[0];
      if (opened?.type === 'session.opened') void this.request('close', { session: opened.session, target: opened.target }).catch(() => undefined);
    } catch { /* The request failed in the end, or the helper is gone: nothing is left to collect. */ }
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

  /** Opens a session on the target. Claude Code starts with `choice`; both providers also take it with each message. */
  async open(provider: Provider, binding: TargetBinding, choice: ModelChoice = {}) {
    const revision = binding.revision();
    if (revision === null) throw new Error('Document closed.');
    const { events } = await this.request('open', { provider, target: binding.target, ...(provider === 'claude' ? { revision, ...choice } : {}) });
    const opened = events[0];
    if (events.length !== 1 || opened?.type !== 'session.opened' || opened.provider !== provider || !sameTarget(binding.target, opened.target))
      throw new Error('Unexpected assistant target.');
    const session = new BoundSession(this, binding, opened);
    if (binding.revision() === null) { await session.close(); throw new Error('Document closed.'); }
    return session;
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
  /** Answers a read. Database responses preserve the last document revision. */
  async answer(call: string, revision: number, result: JsonObject) {
    this.revision();
    if (call !== this.stream.call || !this.stream.turn) throw new Error('Unknown assistant call.');
    return this.replay((await this.client.request('toolResult', { ...this.args, turn: this.stream.turn, call, revision, result })).events);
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
