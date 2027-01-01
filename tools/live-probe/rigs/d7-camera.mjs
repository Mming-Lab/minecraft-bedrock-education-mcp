// D-7: does a take actually last as long as it says it will?
//
// Every rule about filming is compiled on the server and tested there, without a game. What
// cannot be tested there is the one claim the whole design rests on:
//
//   `system.runTimeout` inside the add-on keeps a take to its stated length, where sending
//   `camera ... ease N` commands one at a time from outside never could.
//
// That claim has two halves and this rig measures both. The first is the clock: a take that
// says 260 ticks should finish in about thirteen seconds of wall time, not four and not
// forty. The second is that nothing was refused along the way - the add-on keeps failed
// commands rather than reporting them, precisely so that it stays silent during a recording,
// which means they are invisible until something asks.
//
// It also measures the number `src/tools/camera.ts` is currently guessing: how much JSON a
// single `/scriptevent` can carry. `MAX_PART_CHARACTERS` is set well below every figure
// reported for it because being wrong upwards loses the request in silence. Here the limit is
// found by sending progressively larger loads until one stops arriving.
//
// ## What it does to the world
//
// Nothing. No block is placed. It moves the camera and teleports the player, then puts both
// back. The player should be in spectator before running it - `follow` teleports them to each
// shot, and a survival player arrives in mid-air.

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
  const sent = [];
  let at = seen;
  const pump = setInterval(() => {
    while (at < session.events.length) {
      const message = session.events[at++]?.event?.message;
      if (typeof message === 'string') for (const listener of [...listeners]) listener(message);
    }
  }, 10);

  return {
    stop: () => clearInterval(pump),
    sent,
    transport: {
      async send(commandLine) {
        sent.push(commandLine);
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

/**
 * Four shots of five seconds: twenty seconds in total.
 *
 * Long enough that the question can actually be answered. A six-second take could not be: it
 * takes about four seconds to hand a timeline over (two bridge round trips, each waiting out a
 * quiet window), so "finished inside the window" was true whether the take lasted six seconds
 * or none at all. Twenty seconds puts the take well clear of that constant.
 */
const SECONDS_PER_SHOT = 5;
const SHOTS = 4;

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

    // --- 0. can the add-on in the game actually film? -----------------------------------------
    //
    // Asked as a capability rather than as a version number. `world.bridge_status` compares
    // against the manifest it finds next to `dist/`, and this rig imports a *copy* of `dist`
    // in `.rig-cache` with no `addon/` beside it - so `expectedVersion` reads "not installed"
    // here however healthy the install is. Worth knowing, and not worth gating on.
    //
    // What does gate is whether `camstatus` answers at all. An add-on from before filming
    // existed replies "no handler for camstatus", which is the exact fact this rig needs and
    // cannot be wrong about.
    const status = await tools.get('world.bridge_status').handler({});
    session.note('addon', {
      ...status,
      expected_version_not_readable_here:
        'the rig imports a copy of dist/, so the manifest beside it is missing; ignore upToDate',
    });
    if (!status.connected) {
      session.note('reading', 'The add-on did not answer, so nothing below could run.');
      return;
    }

    // 0.5.0 sends camera.status's failures in parts. Before that the wire format changed at
    // 0.4.0 (a timeline is cut by command now, not by moment), and
    // a 0.3.0 add-on would take a camload, find no `entries` in it, and then refuse the take
    // with "missing part 0" - which reads like a lost message rather than a stale pack. Named
    // literally because `expectedVersion` cannot be read from the copied dist this rig imports.
    const NEEDS = '0.5.0';
    if (status.addonVersion !== NEEDS) {
      session.note(
        'reading',
        `The add-on in the game is ${status.addonVersion} and this rig needs ${NEEDS}. ` +
          'Copy addon/ over and restart Minecraft — pack folders are only scanned at launch.'
      );
      return;
    }

    let canFilm = false;
    let filmingError = null;
    try {
      await tools.get('camera.status').handler({});
      canFilm = true;
    } catch (error) {
      filmingError = error.message;
    }
    session.note('filming_handlers', { present: canFilm, error: filmingError });
    if (!canFilm) {
      session.note(
        'reading',
        `The add-on in the game is ${status.addonVersion} and has no filming handlers (${filmingError}). ` +
          'Copy addon/ over and restart Minecraft — pack folders are only scanned at launch.'
      );
      return;
    }

    // The scriptevent ceiling is no longer measured here. It was, and the answer is in
    // `src/tools/camera.ts`: 281 characters arrive, 481 do not, and going over stops the
    // connection answering anything at all. Measuring it again would cost this connection,
    // because the only way to find the edge is to go over it.
    //
    // What this rig asks now is the question that ceiling was blocking: does a take last as
    // long as it says it does?
    const target = await session.command('querytarget @s', { timeout: 6000 });
    let player = null;
    try {
      const at = JSON.parse(target.body.details)[0].position;
      player = { x: Math.round(at.x), y: Math.round(at.y), z: Math.round(at.z) };
    } catch {
      /* recorded below */
    }
    if (!player) {
      session.note('reading', 'could not find the player, so there is nowhere to point a camera');
      return;
    }

    // --- 1. does a take last as long as it says? ----------------------------------------------
    //
    // Three shots in a ring around where the player is standing, each looking back at them.
    // Nothing is built, so what is in frame does not matter - only the clock does.
    const shots = Array.from({ length: SHOTS }, (_, i) => ({
      kind: 'move',
      pos: {
        x: player.x + Math.round(12 * Math.cos((i * 2 * Math.PI) / SHOTS)),
        y: player.y + 6,
        z: player.z + Math.round(12 * Math.sin((i * 2 * Math.PI) / SHOTS)),
      },
      facing: { x: player.x, y: player.y, z: player.z },
      seconds: SECONDS_PER_SHOT,
      ease: 'in_out_sine',
    }));

    const startedAt = Date.now();
    const accepted = await tools.get('camera.shoot').handler({
      shots,
      // The player is teleported by `follow`; the probe cannot put them in spectator itself,
      // so this is left on and the README says to be in spectator.
      follow: true,
      filming: true,
      restore: true,
    });
    const acceptedAfterMs = Date.now() - startedAt;
    const acceptedAt = Date.now();
    session.note('accepted', { ...accepted, accepted_after_ms: acceptedAfterMs });

    const expectedMs = (accepted.totalTicks / 20) * 1000;

    // --- the decisive reading: ask *during* the take -------------------------------------------
    //
    // Waiting out the whole take and finding it finished proves nothing - a take that ran
    // instantly would look identical. What separates them is asking halfway: if the add-on is
    // really counting ticks, it is still playing and is about halfway through. If the timeline
    // was dumped into the game all at once, it finished long ago.
    //
    // The question costs a round trip, which is why the numbers below are compared loosely.
    // Nothing about this disturbs the take; camera.status only reads.
    await session.wait(expectedMs / 2);
    const midAt = Date.now();
    const midway = await tools.get('camera.status').handler({});
    session.note('status_midway', {
      ...midway,
      asked_at_ms: midAt - acceptedAt,
      expected_tick_about: Math.round(((midAt - acceptedAt) / 1000) * 20),
    });

    await session.wait(expectedMs / 2 + 3000);
    const elapsedMs = Date.now() - startedAt;

    const after = await tools.get('camera.status').handler({});
    session.note('status_after_the_take', after);

    session.note('clock', {
      ticks_promised: accepted.totalTicks,
      seconds_promised: accepted.roundedSeconds,
      accepted_after_ms: acceptedAfterMs,
      elapsed_ms: elapsedMs,
      // The claim, stated so a reader does not have to infer it from the numbers.
      still_playing_halfway: midway.playing === true,
      midway_tick: midway.tick,
      midway_step_of: `${midway.step}/${midway.stepCount}`,
      finished_by_the_end: after.playing === false,
      reached_the_end: after.step === after.stepCount,
      // A take that was dumped into the game rather than clocked would be finished by the time
      // the halfway question was asked. This is the whole measurement.
      the_add_on_is_keeping_time: midway.playing === true && after.playing === false,
    });

    session.note('failures', {
      named: after.failures,
      dropped: after.dropped,
      // Every command in the take was accepted, or it was not. The add-on stays silent during
      // a take on purpose, so this is the only place it can be found out.
      all_commands_accepted: after.failures.length === 0 && after.dropped === 0,
    });

    // --- 3. leave the world as it was found ----------------------------------------------------
    await tools.get('camera.stop').handler({});
    const reset = await tools.get('camera.reset').handler({});
    session.note('restored', { commands: reset.commandCount });

    session.note(
      'reading',
      [
        midway.playing === true && after.playing === false
          ? `The add-on is keeping time: still playing at step ${midway.step}/${midway.stepCount}, tick ${midway.tick}, halfway through a ${accepted.roundedSeconds}s take, and finished by the end.`
          : midway.playing === false
            ? 'The take had already finished when asked halfway through. It is NOT being clocked - it ran as fast as the commands could be sent.'
            : 'The take had still not finished well past its stated length. Something is holding it up.',
        after.failures.length || after.dropped
          ? `${after.failures.length + after.dropped} command(s) in the take were refused — see "failures".`
          : 'Every command in the take was accepted.',
      ].join(' ')
    );
  } finally {
    stop();
  }
}
