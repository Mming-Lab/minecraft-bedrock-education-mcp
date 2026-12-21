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

/** Three shots of two seconds each: long enough to time, short enough to sit through. */
const SECONDS_PER_SHOT = 2;
const SHOTS = 3;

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

    // --- 0. is the add-on the one this server expects? ----------------------------------------
    const status = await tools.get('world.bridge_status').handler({});
    session.note('addon', status);
    if (!status.connected) {
      session.note('reading', 'The add-on did not answer, so nothing below could run.');
      return;
    }
    if (!status.upToDate) {
      session.note(
        'reading',
        `The add-on in the game is ${status.addonVersion} and filming needs ${status.expectedVersion}. ` +
          'Pack folders are only scanned at launch, so the game has to be closed and reopened.'
      );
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
    session.note('accepted', { ...accepted, accepted_after_ms: acceptedAfterMs });

    // The claim: accepting is fast and filming is not. If these are the same number, the take
    // is being played synchronously somewhere and the whole design is not doing what it says.
    const expectedMs = (accepted.totalTicks / 20) * 1000;
    await session.wait(expectedMs + 2000);
    const elapsedMs = Date.now() - startedAt;

    const after = await tools.get('camera.status').handler({});
    session.note('status_after_the_take', after);

    session.note('clock', {
      ticks_promised: accepted.totalTicks,
      seconds_promised: accepted.roundedSeconds,
      accepted_after_ms: acceptedAfterMs,
      elapsed_ms: elapsedMs,
      // Two seconds of slack were waited above, so anything close to the promise is a pass.
      // What this is really looking for is an order-of-magnitude miss.
      returned_before_filming_finished: acceptedAfterMs < expectedMs / 2,
      finished: after.playing === false,
      reached_the_end: after.step === after.stepCount,
    });

    session.note('failures', {
      named: after.failures,
      dropped: after.dropped,
      // Every command in the take was accepted, or it was not. The add-on stays silent during
      // a take on purpose, so this is the only place it can be found out.
      all_commands_accepted: after.failures.length === 0 && after.dropped === 0,
    });

    // --- 2. how much does one scriptevent actually carry? -------------------------------------
    //
    // The number MAX_PART_CHARACTERS is guessing. Loads of growing size are sent straight at
    // the add-on; the first that draws no reply is past the limit.
    const measured = [];
    for (const size of [500, 1000, 1500, 2000, 2500, 3000, 4000]) {
      // A take of one step whose single command is a comment-like no-op padded to length. It
      // is never played: only `camload` is called, and the take is abandoned.
      const padding = 'x'.repeat(Math.max(0, size - 120));
      let arrived = false;
      try {
        const reply = await bridge.request('camload', {
          take: `probe${size}`,
          part: 0,
          of: 1,
          steps: [[0, [`scriptevent probe:pad ${padding}`]]],
        });
        arrived = reply.header?.ok === true;
      } catch (error) {
        log?.(`camload at ${size} failed: ${error.message}`);
      }
      measured.push({ json_characters: size, reply_arrived: arrived });
      if (!arrived) break;
    }

    const largestThatArrived = measured.filter((m) => m.reply_arrived).at(-1)?.json_characters ?? 0;
    session.note('scriptevent_limit', {
      attempts: measured,
      largest_that_arrived: largestThatArrived,
      // What src/tools/camera.ts currently assumes. A constant below the measurement is doing
      // its job; one above it has never been exercised at the point where it matters.
      max_part_characters_constant: 1200,
      constant_is_safe: largestThatArrived >= 1200,
    });

    // --- 3. leave the world as it was found ----------------------------------------------------
    await tools.get('camera.stop').handler({});
    const reset = await tools.get('camera.reset').handler({});
    session.note('restored', { commands: reset.commandCount });

    session.note(
      'reading',
      [
        after.playing
          ? 'The take had not finished when it was asked about, so the clock reading is not usable.'
          : `The take finished. Promised ${accepted.roundedSeconds}s, took about ${Math.round(elapsedMs / 100) / 10}s including a 2s margin.`,
        after.failures.length || after.dropped
          ? `${after.failures.length + after.dropped} command(s) in the take were refused — see "failures".`
          : 'Every command in the take was accepted.',
        `A scriptevent carried ${largestThatArrived} characters of JSON; the server assumes 1200.`,
      ].join(' ')
    );
  } finally {
    stop();
  }
}
