// D-8: build something with the new tools, then film it. The first real use.
//
// d7 proved the mechanism: the add-on keeps time, the parts arrive, nothing is refused. What
// it did not do is use any of it for the thing it was built for. It filmed an empty flat world
// from four points on a circle, which answers "does the clock work" and nothing else.
//
// This builds a small thing and shoots it, and in doing so puts every tool added on this
// branch through one run:
//
//   build.sphere dryRun -> plan.slice      the upper half of a sphere is a dome
//   build.cube   dryRun -> plan.combine    a dome minus a box is a dome with a doorway
//                          plan.place      which is the only way either result reaches the world
//                          plan.move       the same pillar, four times, in four places
//   camera.shoot                           a take with a circle, a push in, and a fade out
//   camera.status                          what the game refused while it was being quiet
//   camera.reset                           hand the view back
//
// Nothing here is a unit test. Every one of those has tests that run without a game; this is
// the question those cannot answer, which is whether the pieces fit together in a world.
//
// ## What it does to the world
//
// It builds. A dome about 11 blocks across with four pillars, placed 20 blocks from the player
// and 1 block above the ground they are standing on. Run it somewhere you do not mind -
// a flat test world is what it was written for. It does not clean up afterwards: the point is
// to have something to look at.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** See d4-roundtrip: the runner caches modules across rebuilds, and `?t=` does not reach imports. */
async function serverModules() {
  const server = path.join(HERE, '..', '..', '..');
  const cache = path.join(server, '.rig-cache');
  fs.rmSync(cache, { recursive: true, force: true });
  const to = path.join(cache, String(Date.now()));
  fs.cpSync(path.join(server, 'dist'), to, { recursive: true });

  const url = (...parts) => pathToFileURL(path.join(to, ...parts)).href;
  const [{ BridgeClient }, { toolsFor }] = await Promise.all([
    import(url('bridge', 'client.js')),
    import(url('tools', 'index.js')),
  ]);
  return { BridgeClient, toolsFor };
}

function transportOver(session, seen) {
  const listeners = new Set();
  let at = seen;
  const pump = setInterval(() => {
    while (at < session.events.length) {
      const message = session.events[at++]?.event?.message;
      if (typeof message === 'string') for (const listener of [...listeners]) listener(message);
    }
  }, 10);

  return {
    stop: () => clearInterval(pump),
    transport: {
      async send(commandLine) {
        await session.command(commandLine, { timeout: 12000 });
      },
      onChat(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
}

function runnerOver(session) {
  return {
    async run(commandLine) {
      const reply = await session.command(commandLine, { timeout: 12000 });
      if (reply.timedOut) throw new Error(`no reply to ${commandLine}`);
      return {
        commandLine,
        statusCode: reply.body?.statusCode ?? 0,
        statusMessage: reply.body?.statusMessage ?? '',
        data: reply.body ?? {},
      };
    },
  };
}

/** Far enough from the player to fit in frame, near enough to stay loaded. */
const AWAY = 20;
const RADIUS = 6;

export async function run(session, { log }) {
  const control = session.events.length;
  await session.command('say probe: chat control', { timeout: 6000 });
  await session.wait(800);
  if (session.events.length === control) {
    session.note('reading', 'No PlayerMessage at all. Nothing below this line means anything.');
    return;
  }

  const { BridgeClient, toolsFor } = await serverModules();
  const { transport, stop } = transportOver(session, session.events.length);

  try {
    const bridge = new BridgeClient(transport, { firstLineMs: 10000, quietMs: 2000 });
    const tools = new Map(toolsFor(bridge, runnerOver(session)).map((tool) => [tool.name, tool]));
    const call = (name, args) => tools.get(name).handler(args);

    const status = await call('world.bridge_status', {});
    if (!status.connected || status.addonVersion !== '0.4.0') {
      session.note('reading', `add-on is ${status.addonVersion}; this rig needs 0.4.0 and a connection.`);
      return;
    }

    const target = await session.command('querytarget @s', { timeout: 6000 });
    let player = null;
    try {
      const at = JSON.parse(target.body.details)[0].position;
      player = { x: Math.round(at.x), y: Math.round(at.y), z: Math.round(at.z) };
    } catch {
      /* recorded below */
    }
    if (!player) {
      session.note('reading', 'could not find the player, so there is nowhere to build');
      return;
    }

    // The ground the player is standing on, with the build starting one block above it.
    const ground = player.y - 1;
    const centre = { x: player.x + AWAY, y: ground + 1, z: player.z };
    session.note('site', { player, centre, radius: RADIUS });

    // --- 1. a dome, which is the upper half of a sphere -----------------------------------------
    //
    // There is no build.dome and there should not be: a dome is a sphere with its lower half
    // taken off, and plan.slice is how that is said. Layers count from 0 at the low end, so
    // the top half is `radius` to `radius * 2`. Before this branch there was no way to say it
    // at all, short of describing the whole thing a character at a time.
    const sphere = await call('build.sphere', {
      center: centre,
      radius: RADIUS,
      block: 'quartz_block',
      hollow: true,
      dryRun: true,
    });
    const dome = await call('plan.slice', {
      planId: sphere.planId,
      axis: 'y',
      from: RADIUS,
      to: RADIUS * 2,
    });
    session.note('dome', { sphere: sphere.blockCount, after_slice: dome.blockCount });

    // --- 2. a doorway, which is the dome minus a box --------------------------------------------
    const doorway = await call('build.cube', {
      corner1: { x: centre.x - RADIUS - 1, y: centre.y, z: centre.z - 1 },
      corner2: { x: centre.x - RADIUS + 1, y: centre.y + 2, z: centre.z + 1 },
      block: 'air',
      dryRun: true,
    });
    const withDoor = await call('plan.combine', {
      op: 'minus',
      planIds: [dome.planId, doorway.planId],
    });
    session.note('doorway', {
      dome: dome.blockCount,
      cut_away: dome.blockCount - withDoor.blockCount,
      blocksDiffered: withDoor.blocksDiffered,
    });

    const built = await call('plan.place', { planId: withDoor.planId });
    session.note('placed_dome', {
      blocks: built.blockCount,
      commands: built.commandCount,
      unsent: built.unsent.length,
      negative: built.negative.length,
    });

    // --- 3. four pillars from one plan ----------------------------------------------------------
    //
    // Worked out once and moved three times, which is what plan.move is for. Before this branch
    // the same four pillars were four separate calculations.
    const pillar = await call('build.cylinder', {
      center: { x: centre.x - RADIUS - 3, y: centre.y, z: centre.z - RADIUS - 3 },
      radius: 1,
      height: 5,
      block: 'polished_andesite',
      dryRun: true,
    });
    const corners = [
      { x: 0, y: 0, z: 0 },
      { x: (RADIUS + 3) * 2, y: 0, z: 0 },
      { x: 0, y: 0, z: (RADIUS + 3) * 2 },
      { x: (RADIUS + 3) * 2, y: 0, z: (RADIUS + 3) * 2 },
    ];
    let pillarBlocks = 0;
    for (const by of corners) {
      const moved = by.x === 0 && by.z === 0 ? pillar : await call('plan.move', { planId: pillar.planId, by });
      const placed = await call('plan.place', { planId: moved.planId });
      pillarBlocks += placed.blockCount;
    }
    session.note('pillars', { from_one_plan: corners.length, blocks: pillarBlocks });

    // --- 4. film it -----------------------------------------------------------------------------
    //
    // A circle at eye height, then a push in to the doorway, then a fade out. All of it is one
    // take: the add-on holds the clock, and this returns long before the camera stops moving.
    const ring = 16;
    const look = { x: centre.x, y: centre.y + 2, z: centre.z };
    const around = (angle, up) => ({
      x: centre.x + Math.round(ring * Math.cos(angle)),
      y: centre.y + up,
      z: centre.z + Math.round(ring * Math.sin(angle)),
    });

    const shots = [
      { kind: 'move', pos: around(Math.PI, 8), facing: look, seconds: 0 },
      { kind: 'move', pos: around(Math.PI * 1.5, 7), facing: look, seconds: 4, ease: 'in_out_sine' },
      { kind: 'move', pos: around(Math.PI * 2, 5), facing: look, seconds: 4, ease: 'linear' },
      { kind: 'move', pos: around(Math.PI * 2.5, 3), facing: look, seconds: 4, ease: 'linear' },
      // In through the doorway, which is on the west side.
      { kind: 'move', pos: { x: centre.x - RADIUS - 6, y: centre.y + 1, z: centre.z }, facing: look, seconds: 4, ease: 'in_out_sine' },
      { kind: 'hold', seconds: 1 },
      { kind: 'fade', color: { red: 0, green: 0, blue: 0 }, in: 1, hold: 1, out: 1 },
    ];

    const startedAt = Date.now();
    const take = await call('camera.shoot', { shots, follow: true, filming: true, restore: true });
    session.note('take', { ...take, accepted_after_ms: Date.now() - startedAt });

    await session.wait((take.totalTicks / 20) * 1000 + 3000);
    const after = await call('camera.status', {});
    session.note('after_the_take', after);

    await call('camera.reset', {});

    session.note(
      'reading',
      [
        `Built a dome of ${built.blockCount} blocks with a doorway cut out of it and ${corners.length} pillars from one plan.`,
        `Filmed ${shots.length} shots over ${take.roundedSeconds}s in ${take.partCount} parts.`,
        after.playing === false && after.step === after.stepCount
          ? 'The take ran to the end.'
          : `The take did not finish: step ${after.step}/${after.stepCount}.`,
        after.failures.length || after.dropped
          ? `${after.failures.length + after.dropped} command(s) were refused — see after_the_take.`
          : 'Nothing was refused.',
        built.unsent.length ? `${built.unsent.length} build command(s) never reached the game.` : '',
      ]
        .filter(Boolean)
        .join(' ')
    );
  } finally {
    stop();
  }
}
