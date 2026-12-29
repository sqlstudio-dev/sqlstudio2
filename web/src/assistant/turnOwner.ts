import type { BoundSession } from './client';

/** Anything but idle is an active turn: the user can stop it, and until it ends the conversation stays. */
export type Phase = 'idle' | 'starting' | 'running' | 'stopping';
export type TurnEnd = { status: 'completed' | 'cancelled' } | { status: 'failed'; error: unknown };
interface Turn {
  /** The provider has accepted the message, so there is something to cancel. */
  started: boolean;
  stopping: boolean;
  cancelled: boolean;
}

/**
 * The one owner of a conversation's session and of its turn, from sending a message until the turn has ended. It decides
 * from its own state, never from what is on screen, which lags behind: Stop and the end of a start can meet in any order
 * and still lead to exactly one cancellation. `show` and `ended` tell the page, `ended` once per turn.
 */
export class TurnOwner {
  private session: BoundSession | null = null;
  private turn: Turn | null = null;
  private attached = false;
  constructor(private readonly show: (phase: Phase) => void, private readonly ended: (end: TurnEnd) => void) {}

  get busy() { return this.turn !== null; }

  /** Ties the session to the mounted conversation; the returned function closes it, also one that is still opening. */
  attach() {
    this.attached = true;
    return () => {
      this.attached = false;
      this.closeSession();
    };
  }

  /** Opens a session unless the conversation has one, then starts a turn. `open` must drop a session nobody wants any more. */
  async run(open: (wanted: () => boolean) => Promise<BoundSession>, start: (session: BoundSession) => Promise<unknown>) {
    if (this.turn) return;
    const turn: Turn = { started: false, stopping: false, cancelled: false };
    const current = () => this.attached && this.turn === turn;
    this.turn = turn;
    this.show('starting');
    try {
      const session = this.session ?? await open(current);
      if (!current()) { if (session !== this.session) await session.close(); return; }
      this.session = session;
      await start(session);
      if (!current()) return;
      turn.started = true;
      if (turn.stopping) this.cancel(turn);
      else this.show('running');
    } catch (error) { this.fail(turn, error); }
  }

  /** The running turn, for polling. How it went is reported with it, so a late report cannot end another turn. */
  running() {
    const { turn, session } = this;
    if (!turn?.started || turn.stopping || !session) return null;
    return { session,
      /** The provider ended the turn, well or not; the session goes on. */
      end: (end: TurnEnd) => this.finish(turn, end),
      fail: (error: unknown) => this.fail(turn, error) };
  }

  /** Stops the turn, whatever it is doing. False when there is nothing left to stop. */
  stop() {
    const { turn } = this;
    if (!turn || turn.stopping) return false;
    turn.stopping = true;
    // Nothing was sent yet, and `open` drops the session.
    if (!this.session) { this.finish(turn, { status: 'cancelled' }); return true; }
    this.show('stopping');
    this.cancel(turn);
    return true;
  }

  /** Called by Stop and by a start that completes: whichever comes last cancels, because before that there is no turn to cancel. */
  private cancel(turn: Turn) {
    if (!turn.started || turn.cancelled || !this.session) return;
    turn.cancelled = true;
    this.session.cancel().then(() => this.finish(turn, { status: 'cancelled' }), error => this.fail(turn, error));
  }

  /** After a failure the session is not used again; the next message opens another one. */
  private fail(turn: Turn, error: unknown) {
    if (this.turn !== turn) return;
    this.closeSession();
    this.finish(turn, { status: 'failed', error });
  }

  private finish(turn: Turn, end: TurnEnd) {
    if (this.turn !== turn) return;
    this.turn = null;
    if (!this.attached) return;
    this.show('idle');
    this.ended(end);
  }

  private closeSession() {
    void this.session?.close().catch(() => undefined);
    this.session = null;
  }
}
