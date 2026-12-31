import { describe, expect, it } from 'vitest';
import type { BoundSession } from '../src/assistant/client';
import { TurnOwner, type Phase, type TurnEnd } from '../src/assistant/turnOwner';

/** Every request of the session stays open until the test answers it, so each event can come at each moment. */
function setup() {
  const phases: Phase[] = [];
  const ends: TurnEnd[] = [];
  const owner = new TurnOwner(phase => phases.push(phase), end => ends.push(end));
  const detach = owner.attach();
  const opens: PromiseWithResolvers<BoundSession>[] = [];
  const starts: PromiseWithResolvers<void>[] = [];
  const cancels: PromiseWithResolvers<never[]>[] = [];
  const closed: number[] = [];
  const wanted: (() => boolean)[] = [];
  const session = (id: number) => ({
    cancel: () => { const cancel = Promise.withResolvers<never[]>(); cancels.push(cancel); return cancel.promise; },
    close: () => { if (!closed.includes(id)) closed.push(id); return Promise.resolve(); },
  }) as unknown as BoundSession;
  const send = () => void owner.run(isWanted => { wanted.push(isWanted); const open = Promise.withResolvers<BoundSession>(); opens.push(open); return open.promise; },
    () => { const start = Promise.withResolvers<void>(); starts.push(start); return start.promise; });
  return { owner, detach, phases, ends, opens, starts, cancels, closed, wanted, session, send };
}
type World = ReturnType<typeof setup>;
const settled = () => new Promise(resolve => setTimeout(resolve));

const states: Record<string, (world: World) => Promise<void>> = {
  opening: async world => { world.send(); await settled(); },
  starting: async world => { await states.opening(world); world.opens[0].resolve(world.session(0)); await settled(); },
  running: async world => { await states.starting(world); world.starts[0].resolve(); await settled(); },
  'stopping, not started yet': async world => { await states.starting(world); world.owner.stop(); await settled(); },
  'stopping, being cancelled': async world => { await states.running(world); world.owner.stop(); await settled(); },
};
/** Answers everything still open: `lost` fails it, as when the helper is gone. */
async function answerAll(world: World, lost = false) {
  for (let round = 0; round < 4; round++) {
    world.opens.forEach((open, id) => lost ? open.reject(new Error('lost')) : open.resolve(world.session(id)));
    world.starts.forEach(start => lost ? start.reject(new Error('lost')) : start.resolve());
    world.cancels.forEach(cancel => lost ? cancel.reject(new Error('lost')) : cancel.resolve([]));
    await settled();
  }
}
const events: Record<string, (world: World) => Promise<void>> = {
  'is stopped': async world => { world.owner.stop(); world.owner.stop(); await answerAll(world); },
  'is stopped as its answer arrives': async world => { const answers = answerAll(world); world.owner.stop(); await answers; },
  'loses the helper': async world => { await answerAll(world, true); world.owner.running()?.fail(new Error('lost')); },
  'is stopped and loses the helper': async world => { world.owner.stop(); await answerAll(world, true); },
  'is stopped after its session closed': async world => { world.owner.running()?.fail(new Error('Document closed.')); world.owner.stop(); await answerAll(world); },
};

describe('the owner of a turn', () => {
  it.each(Object.keys(states).flatMap(state => Object.keys(events).map(event => [state, event] as const)))(
    'ends once and can go on when a turn that is %s %s', async (state, event) => {
      const world = setup();
      await states[state](world);
      await events[event](world);
      // A turn that got an answer after all runs; the user can still stop it.
      if (world.owner.running()) { world.owner.stop(); await answerAll(world); }
      expect([world.owner.busy, world.phases.at(-1), world.ends.length]).toEqual([false, 'idle', 1]);
      expect(world.cancels.length).toBeLessThanOrEqual(1);
      // Its session is closed, or it is the one the next message uses.
      const opened = world.opens.length;
      world.send();
      await answerAll(world);
      expect(world.owner.running()).not.toBeNull();
      const reused = world.opens.length === opened;
      expect(reused).toBe(!world.closed.includes(0) && state !== 'opening' && world.ends[0].status === 'cancelled');
    });

  it.each(Object.keys(states))('closes the session and reports nothing when its conversation goes away while it is %s', async state => {
    const world = setup();
    await states[state](world);
    const shown = world.phases.length;
    world.detach();
    await answerAll(world);
    expect(world.closed).toEqual([0]);
    expect([world.phases.length, world.ends.length]).toEqual([shown, 0]);
    expect(world.wanted[0]()).toBe(false);
  });

  it('cancels once when Stop comes between the start being answered and the page showing that', async () => {
    const world = setup();
    await states.starting(world);
    world.starts[0].resolve();
    await settled();
    // The page may still show "starting"; the owner does not ask it.
    expect(world.phases.at(-1)).toBe('running');
    world.owner.stop();
    expect(world.cancels).toHaveLength(1);
    await answerAll(world);
    expect(world.ends).toEqual([{ status: 'cancelled' }]);
  });

  it('takes one message at a time and ignores what an earlier turn reports late', async () => {
    const world = setup();
    await states.running(world);
    const first = world.owner.running()!;
    world.send();
    expect(world.starts).toHaveLength(1);
    first.end({ status: 'completed' });
    world.send();
    await answerAll(world);
    first.fail(new Error('late'));
    first.end({ status: 'cancelled' });
    expect(world.owner.running()).not.toBeNull();
    expect(world.closed).toEqual([]);
    expect(world.ends).toEqual([{ status: 'completed' }]);
  });
});
