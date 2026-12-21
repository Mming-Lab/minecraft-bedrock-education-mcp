/**
 * Filming.
 *
 * The one thing to understand before reading any of this: **these tools return before the
 * camera has finished moving.** `camera.shoot` hands a timeline to the add-on, waits only
 * long enough to be told it was accepted, and comes back. The take then plays inside the
 * game for however long it lasts.
 *
 * That is not a shortcut. A ninety-second tool call would pass the MCP client's default
 * request timeout, which is sixty seconds, so a filmed sequence cannot be one blocking call
 * whatever else is true. And the alternative that was already being used - writing `camera`
 * commands one at a time through `world.run_command` - cannot keep time at all: the command
 * returns the instant the game receives it, the ease runs on in the background, and sending
 * the next shot early replaces the one in flight. A shot written as seven seconds was seven
 * seconds only if the model happened to spend seven seconds thinking.
 *
 * So the result of `camera.shoot` says `accepted`, and never says filmed. What actually
 * happened is `camera.status`, asked afterwards - afterwards because asking during a take is
 * fine but pointless, and the whole point of this design is that nothing interrupts it.
 *
 * `camera.set` and `camera.reset` are in here too and do not go near the add-on: they are
 * single commands with nothing to wait for, so they go straight down the socket.
 */

import { z } from 'zod';

import {
  INPUT_IDS,
  InstantShot,
  RESTORE_COMMANDS,
  Shot,
  TICKS_PER_SECOND,
  Timeline,
  compileShot,
  compileTimeline,
  flattenSteps,
  type TimelineEntry,
} from '../camera/index.js';
import type { CommandRunner } from '../bridge/index.js';
import { defineTool, type AnyToolDefinition } from './types.js';
import type { WorldBridge } from './world.js';

/**
 * The longest `scriptevent` command line this will build.
 *
 * Measured, not guessed. On Education Edition a command line of 281 characters arrives and one
 * of 481 does not - and the penalty for going over is not a dropped request. It stops the
 * connection answering **anything** at all: the 481-character attempt killed every later
 * request in the same session, including a plain `say`, which is how the ceiling was found at
 * all. (`tools/live-probe/rigs/d7-camera.mjs`, dump 2026-12-21T03-42-19Z.)
 *
 * So 220 rather than 281. The bracket is 281..481 and only its lower end has been confirmed to
 * work; a budget that creeps up to the edge of a cliff whose penalty is a dead connection is
 * not worth the round trips it saves. Parts are sent together, so more of them costs almost
 * nothing.
 *
 * Spaces in the payload were the other suspect and are not a problem: 94 characters carrying a
 * space answered normally. Worth recording because nothing in this project had sent one before
 * - every other request is JSON of numbers.
 */
const MAX_COMMAND_CHARACTERS = 220;

/** What the wrapper costs, so the budget can be spent on entries rather than on the envelope. */
const ENVELOPE = 'scriptevent mcp:camload tzz {"take":"tzz","part":99,"of":99,"entries":}'.length;

/** Take ids only have to be unique within a session and short enough not to cost line budget. */
let nextTake = 0;
function mintTake(): string {
  return `t${(nextTake++).toString(36)}`;
}

/**
 * Packs a timeline into parts that will survive the trip.
 *
 * The unit is one command, not one step. A step cannot be the unit: `restore` is sixteen
 * commands in a single tick, far past the budget, so a splitter that could only cut between
 * steps would have to send it whole - and sending something whole that is over the ceiling
 * kills the connection. Cutting by command means every split point is legal, and the add-on
 * regroups consecutive entries on the same tick when it plays them.
 *
 * A single entry over budget is still possible in principle and is sent on its own rather than
 * dropped: the add-on's `of` count makes a part that vanishes a reported failure rather than a
 * sequence with a hole in it, and no command this compiles comes close - the longest is a
 * camera move at about 90 characters.
 */
export function partition(entries: readonly TimelineEntry[]): TimelineEntry[][] {
  const budget = MAX_COMMAND_CHARACTERS - ENVELOPE;
  const parts: TimelineEntry[][] = [];
  let current: TimelineEntry[] = [];

  for (const entry of entries) {
    const withEntry = [...current, entry];
    if (JSON.stringify(withEntry).length > budget && current.length > 0) {
      parts.push(current);
      current = [entry];
    } else {
      current = withEntry;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/** The add-on's answer, or the reason it refused. */
function answerOf(reply: { header: Record<string, unknown> }): Record<string, unknown> {
  const header = reply.header;
  if (header.ok === false) {
    throw new Error(String(header.error ?? 'the add-on refused the request without saying why'));
  }
  return header;
}

const Failure = z.object({
  tick: z.number().int().describe('Ticks from the start of the take, so it can be matched to a shot.'),
  command: z.string().describe('The command the game refused, exactly as it was sent.'),
  error: z.string().describe('What the game said about it.'),
});

export const cameraShoot = (bridge: WorldBridge) =>
  defineTool({
    name: 'camera.shoot',
    title: 'Film a sequence of shots',
    description: [
      'Run a sequence of camera shots in time, as a single take. Give the shots in order; each one starts when the one before it finishes.',
      'This returns as soon as the game has accepted the take, NOT when filming has finished — the take then plays inside the game for its full length. It reports how long that will be; call camera.status afterwards to find out how it went.',
      'Do NOT write camera commands with world.run_command instead. Those return the instant the game receives them while the movement carries on in the background, so the next command cuts the previous shot short, and a shot written as seven seconds lasts as long as the gap before the next call happens to be. That is the whole reason this tool exists.',
      'It needs the bridge add-on, like the world reading tools. Check with world.bridge_status if a take is refused.',
      'The player is teleported to each shot’s end position unless follow is turned off, because the free camera does not load chunks and a camera in an unloaded area films nothing. So put the player in spectator first, or they will fall.',
      'What it cannot cover is the ground between two shots. A sweep that crosses a long way may pass over chunks nobody loaded; load them first with world.load_area.',
      'Nothing is written to the screen while a take runs — no chat, no progress. That is deliberate: one line of text in shot three ruins the recording.',
    ].join(' '),
    inputSchema: Timeline.shape,
    outputSchema: {
      accepted: z
        .boolean()
        .describe('True once the game has taken the timeline and begun playing it. It does not mean filming has finished.'),
      take: z.string().describe('Name for this take. Pass nothing to camera.status; it reports the current one.'),
      shotCount: z.number().int().describe('How many shots were sent.'),
      stepCount: z.number().int().describe('How many moments in time those shots came to, after shots that happen together were merged.'),
      partCount: z.number().int().describe('How many messages the timeline had to be split across to reach the game.'),
      totalTicks: z.number().int().describe('How long the take lasts, in ticks. There are 20 to a second.'),
      requestedSeconds: z.number().describe('The total you asked for.'),
      roundedSeconds: z.number().describe('The total it will actually take, after each duration landed on a tick.'),
      rounded: z
        .boolean()
        .describe('True when those two differ, which means at least one shot was not a whole number of ticks.'),
      replaced: z
        .boolean()
        .describe('True when a take was already running and this one stopped it. Two takes cannot share one camera.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    handler: async (args) => {
      const compiled = compileTimeline(args);
      const parts = partition(flattenSteps(compiled.steps));
      const take = mintTake();

      // Loaded first, played second. The add-on cannot start a take it has not fully received,
      // and splitting the load from the start is what lets it say which part went missing
      // rather than playing a sequence with a hole in it.
      //
      // All at once, not one after another. Every round trip through the bridge waits out a
      // quiet window - 1.5 seconds by default - before it resolves, so loading in turn makes
      // the time to *start* a take grow with its length: at the top of the allowed range that
      // is a minute of loading, which passes the client's own request timeout. The failure
      // this whole design exists to avoid, reintroduced at the loading step.
      //
      // Safe to overlap because each request carries its own id and `BridgeClient.request`
      // ignores every line that is not its own, and because the parts are numbered rather
      // than ordered - the add-on files each by index and only assembles them at `camshoot`.
      await Promise.all(
        parts.map(async (part, index) =>
          answerOf(
            await bridge.request('camload', {
              take,
              part: index,
              of: parts.length,
              entries: part,
            })
          )
        )
      );

      const started = answerOf(
        await bridge.request('camshoot', {
          take,
          totalTicks: compiled.totalTicks,
          shots: compiled.shotCount,
        })
      );

      return {
        // The strongest true statement available here. The take is running; nobody has seen it.
        accepted: true,
        take,
        shotCount: compiled.shotCount,
        stepCount: compiled.steps.length,
        partCount: parts.length,
        totalTicks: compiled.totalTicks,
        requestedSeconds: compiled.requestedSeconds,
        roundedSeconds: compiled.roundedSeconds,
        rounded: compiled.requestedSeconds !== compiled.roundedSeconds,
        replaced: started.replaced === true,
      };
    },
  });

export const cameraStatus = (bridge: WorldBridge) =>
  defineTool({
    name: 'camera.status',
    title: 'How the take went',
    description: [
      'Ask the game how far a take has got, and what went wrong while it was running.',
      'Nothing is reported while a take plays, because anything said would be on screen and in the recording. This is where that is collected instead: commands the game refused are kept and named here.',
      'Call it after a take has had time to finish. camera.shoot says how many ticks the take lasts, and there are 20 ticks to a second.',
      'Do NOT poll it during a take to wait for the end. It costs a round trip each time and changes nothing; work out the end from the length camera.shoot reported.',
      'It cannot tell you what the shot looked like. Whether the subject was in frame is a question for the recording, not for this server.',
    ].join(' '),
    inputSchema: {},
    outputSchema: {
      playing: z.boolean().describe('True while a take is still running.'),
      take: z.string().nullable().describe('The take being played or last played. Null when nothing ever was.'),
      step: z.number().int().describe('How many moments of the timeline have run.'),
      stepCount: z.number().int().describe('How many there are in total.'),
      tick: z.number().int().describe('Ticks since the take started.'),
      totalTicks: z.number().int().describe('How long the take lasts in total.'),
      failures: z
        .array(Failure)
        .describe('Commands the game refused, named. An empty list means every command in the take was accepted.'),
      dropped: z
        .number()
        .int()
        .describe('Failures past the first 32, counted rather than named so the answer still fits in one message.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: false },
    handler: async () => {
      const answer = answerOf(await bridge.request('camstatus'));
      return {
        playing: answer.playing === true,
        take: typeof answer.take === 'string' ? answer.take : null,
        step: Number(answer.step ?? 0),
        stepCount: Number(answer.steps ?? 0),
        tick: Number(answer.tick ?? 0),
        totalTicks: Number(answer.totalTicks ?? 0),
        failures: Array.isArray(answer.failures) ? (answer.failures as z.infer<typeof Failure>[]) : [],
        dropped: Number(answer.dropped ?? 0),
      };
    },
  });

export const cameraStop = (bridge: WorldBridge) =>
  defineTool({
    name: 'camera.stop',
    title: 'Stop the take',
    description: [
      'Stop a take that is running. The camera stays exactly where the take left it.',
      'Use it when a sequence turned out wrong and you do not want to wait out the rest of it.',
      'It does not put anything back. The camera is still detached, the HUD is still hidden and the controls are still taken away, because stopping is not the same as finishing — call camera.reset for that.',
      'Do NOT use it to end a take that was going to end anyway. A take that runs to the end restores everything itself unless restore was turned off.',
    ].join(' '),
    inputSchema: {},
    outputSchema: {
      stopped: z.boolean().describe('True if a take was running. False means there was nothing to stop.'),
      tick: z.number().int().describe('How far into the take it got, in ticks.'),
    },
    annotations: { readOnlyHint: false, idempotentHint: true },
    handler: async () => {
      const answer = answerOf(await bridge.request('camstop'));
      return { stopped: answer.stopped === true, tick: Number(answer.tick ?? 0) };
    },
  });

// --- the two that do not need the add-on ------------------------------------------------------
//
// Neither waits for anything, so neither needs a clock inside the game and neither goes near
// the add-on. That also means they work in a world where the add-on was never installed, which
// matters more than it sounds: finding where to put the camera for a shot is done by eye, one
// position at a time, and that is the part a person does before any of the rest is useful.

export const cameraSet = (runner: CommandRunner) =>
  defineTool({
    name: 'camera.set',
    title: 'Put the camera somewhere now',
    description: [
      'Do one camera thing immediately — place it, point it, zoom, shake, fade, or attach it to something.',
      'This is for finding a shot. Put the camera where you think it should go, look at what it sees, move it, and repeat; then write the positions you settled on into camera.shoot.',
      'It returns straight away and does not wait for any movement to finish, so a second call made too soon replaces the first one mid-move.',
      'Do NOT use it to film a sequence. Shots sent one at a time cannot keep time — each one cuts the one before it short — which is exactly the problem camera.shoot exists to solve.',
      'It needs no add-on; the command goes straight to the game.',
    ].join(' '),
    inputSchema: {
      shot: InstantShot.describe(
        'One shot. Everything camera.shoot accepts except "hold", which is time passing rather than something the camera does.'
      ),
    },
    outputSchema: {
      commands: z.array(z.string()).describe('What was sent, exactly as the game received it.'),
      seconds: z
        .number()
        .describe('How long the game will take over it. The tool does not wait that long; it returns at once.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: async (args) => {
      const { commands, ticks } = compileShot(args.shot);
      for (const command of commands) await runner.run(command);
      return { commands, seconds: ticks / TICKS_PER_SECOND };
    },
  });

export const cameraReset = (runner: CommandRunner) =>
  defineTool({
    name: 'camera.reset',
    title: 'Give the player back their view',
    description: [
      'Put everything filming changes back: the camera, the zoom, any attachment, the shake, the HUD, and every movement control.',
      'Use it after camera.stop, after a take that was sent with restore turned off, or whenever a world has been left in a filming state and nobody is sure what was changed.',
      'It is safe to call when nothing is wrong. Every command it sends is a reset, so running it on a world that was already fine changes nothing.',
      'It switches all eleven movement controls back on, not only the four a take takes away, so a control disabled by something else is also restored.',
      'Do NOT use it to stop a take that is still running. The take would carry on and undo this a moment later; stop it first with camera.stop.',
    ].join(' '),
    inputSchema: {},
    outputSchema: {
      commands: z.array(z.string()).describe('What was sent, exactly as the game received it.'),
      commandCount: z.number().int().describe('How many commands that was.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: async () => {
      for (const command of RESTORE_COMMANDS) await runner.run(command);
      return { commands: [...RESTORE_COMMANDS], commandCount: RESTORE_COMMANDS.length };
    },
  });

export function cameraTools(bridge: WorldBridge, runner: CommandRunner): AnyToolDefinition[] {
  return [
    cameraShoot(bridge),
    cameraStatus(bridge),
    cameraStop(bridge),
    cameraSet(runner),
    cameraReset(runner),
  ] as unknown as AnyToolDefinition[];
}

// Re-exported so the tool surface and the live-probe rigs agree on what a control is called.
export { INPUT_IDS, Shot };
