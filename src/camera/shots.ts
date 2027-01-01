/**
 * A list of shots, compiled into commands on ticks.
 *
 * ## Why anything is compiled at all
 *
 * `camera @s ... ease 7 ...` returns the instant the game receives it and interpolates for
 * seven seconds afterwards. Whoever sends the next shot therefore has to wait, and a model
 * has no way to wait: there is no sleep on the tool surface, and the server answering "done"
 * means "the game took the command", not "the move finished". Sending the next shot early
 * does not break the motion - it silently replaces it, so the shot is cut short. That is why
 * a hand-written seven-second shot has never actually been seven seconds; whether it got
 * close depended on how long the model happened to think.
 *
 * Waiting on the server was the obvious fix and is the wrong one. The MCP client's default
 * request timeout is sixty seconds, a filmed sequence is minutes, and a timeline flowing
 * through `setTimeout` plus a WebSocket round trip wobbles by tens of milliseconds a shot.
 *
 * So the waiting happens inside the game, where `system.runTimeout` counts ticks exactly. The
 * add-on, though, only runs inside Minecraft, so nothing it decides can be tested on a
 * developer's machine. Therefore it decides nothing: this file compiles the whole timeline
 * down to "at tick N, run these commands", and the add-on plays it back without reading it.
 * Every rule about filming is here, where a test can reach it.
 *
 * ## Why the rounded duration is what the game is told
 *
 * A shot of 0.01 seconds cannot happen: a tick is 0.05. It becomes one tick, and the `ease`
 * sent to the game says 0.05 rather than 0.01 - otherwise the game would finish interpolating
 * while the timeline was still waiting, and the two clocks would drift apart over a sequence.
 * The difference between what was asked for and what will happen is reported rather than
 * swallowed.
 *
 * ## Why nothing here speaks
 *
 * No command in a compiled timeline puts text on the screen, and `test/camera-shots.test.mjs`
 * checks it. The MakeCode extension this borrows its command spellings from reports progress
 * with `player.tell`, which is right for a build and fatal for a take: one line of chat in
 * shot three ruins the recording, however correct the rest of the sequence was.
 */

import { z } from 'zod';

/**
 * The 32 easing curves, in the order the MakeCode extension lists them.
 *
 * These are the game's own identifiers, confirmed on Education Edition. They are an enum
 * rather than a string because a misspelling is otherwise indistinguishable from a working
 * shot until the recording is watched back - the command fails, the next one replaces it, and
 * what is left is a cut where a move should have been.
 */
export const EASE_IDS = [
  'linear',
  'spring',
  'in_quad',
  'out_quad',
  'in_out_quad',
  'in_cubic',
  'out_cubic',
  'in_out_cubic',
  'in_quart',
  'out_quart',
  'in_out_quart',
  'in_quint',
  'out_quint',
  'in_out_quint',
  'in_sine',
  'out_sine',
  'in_out_sine',
  'in_expo',
  'out_expo',
  'in_out_expo',
  'in_circ',
  'out_circ',
  'in_out_circ',
  'in_bounce',
  'out_bounce',
  'in_out_bounce',
  'in_back',
  'out_back',
  'in_out_back',
  'in_elastic',
  'out_elastic',
  'in_out_elastic',
] as const;

/**
 * Every control `inputpermission` can take away, in the game's spelling.
 *
 * Note `camera` here means the player's own look control, not the filming camera. The first
 * four are what `filming` switches off; all eleven are what `restore` switches back on,
 * because a sequence that only restores what it took leaves anything an earlier take disabled
 * still disabled.
 */
export const INPUT_IDS = [
  'movement',
  'camera',
  'jump',
  'sneak',
  'lateral_movement',
  'mount',
  'dismount',
  'move_forward',
  'move_backward',
  'move_left',
  'move_right',
] as const;

/** What `filming` takes away: enough to hold the player still without locking them in place. */
const FILMING_INPUTS = INPUT_IDS.slice(0, 4);

/** Bedrock runs at twenty ticks a second, and the add-on waits in ticks. */
export const TICKS_PER_SECOND = 20;

/** The longest any one stage of a fade may be. The game refuses more. */
const FADE_MAX_SECONDS = 10;

/**
 * Rounds a number for a command line.
 *
 * Not cosmetic: an unrounded float can reach exponent notation, and `1e-7` in a command line
 * is a parse error rather than a very small number.
 */
function num(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Seconds onto the tick grid. Anything asked for at all gets at least one tick. */
function ticksFor(seconds: number): number {
  if (seconds <= 0) return 0;
  return Math.max(1, Math.round(seconds * TICKS_PER_SECOND));
}

const Seconds = z
  .number()
  .min(0)
  .max(600)
  .describe('How long this takes, in seconds. Rounded to the nearest tick, which is 1/20 of a second.');

/**
 * Where the camera goes.
 *
 * Decimals allowed, unlike every block coordinate on this surface: the camera is not on the
 * block grid, and half a block is the difference between looking down the middle of a corridor
 * and looking down its wall.
 */
const CameraCoordinate = z.object({
  x: z.number().min(-30_000_000).max(30_000_000).describe('East-west. Increases to the east.'),
  y: z.number().min(-512).max(512).describe('Height. An ordinary world runs from -64 to 319.'),
  z: z.number().min(-30_000_000).max(30_000_000).describe('North-south. Increases to the south.'),
});

const Rotation = z.object({
  pitch: z
    .number()
    .min(-90)
    .max(90)
    .describe('Up and down. -90 looks straight up, 0 is level, 90 looks straight down.'),
  yaw: z
    .number()
    .min(-180)
    .max(180)
    .describe('Left and right. 0 faces south, -90 faces east, 90 faces west, 180 faces north.'),
});

const Colour = z.object({
  red: z.number().int().min(0).max(255).describe('Red channel, 0 to 255.'),
  green: z.number().int().min(0).max(255).describe('Green channel, 0 to 255.'),
  blue: z.number().int().min(0).max(255).describe('Blue channel, 0 to 255.'),
});

/**
 * A target selector, and nothing that could be two commands.
 *
 * The string is spliced into a command line, so this is the last place that looks at it.
 * Deliberately narrow: a selector needs no spaces, and refusing them here means a value can
 * never end a command and begin another.
 */
const TargetSelector = z
  .string()
  .regex(
    /^@[aeprs](\[[^\][\s]*\])?$/,
    'a target selector such as @s, @p, or @e with square-bracketed rules and no spaces'
  )
  .describe('Who to point the camera at, as a target selector. Add "c=1" so it picks exactly one.');

const MoveShot = z
  .object({
    kind: z.literal('move').describe('Put the camera somewhere, moving smoothly if seconds is above 0.'),
    pos: CameraCoordinate.describe('Where the camera ends up.'),
    facing: CameraCoordinate.optional().describe(
      'A point to look at. The camera keeps aiming at it for the whole move. Give this or rot, not both.'
    ),
    rot: Rotation.optional().describe(
      'A fixed angle to look along, for when there is nothing to aim at. Give this or facing, not both.'
    ),
    seconds: Seconds.describe('How long the move takes. 0 cuts straight there instead of moving.'),
    ease: z
      .enum(EASE_IDS)
      .optional()
      .describe(
        'How the movement is paced. "in_out_sine" starts and stops gently and is the default. "linear" is a constant speed, which is what a sequence of shots around a circle wants.'
      ),
  })
  .refine((shot) => !(shot.facing !== undefined && shot.rot !== undefined), {
    message: 'give facing or rot, not both — a shot cannot aim at a point and hold an angle at once',
    path: ['facing'],
  });

const HoldShot = z.object({
  kind: z.literal('hold').describe('Stay exactly where the last shot left the camera.'),
  seconds: Seconds.describe('How long to hold still.'),
});

const FovShot = z.object({
  kind: z.literal('fov').describe('Zoom, by changing the field of view.'),
  degrees: z
    .number()
    .min(30)
    .max(110)
    .describe('Field of view in degrees. Small is zoomed in; 30 is a long lens, 110 is very wide.'),
  seconds: Seconds.describe('How long the zoom takes. 0 snaps.'),
  ease: z.enum(EASE_IDS).optional().describe('How the zoom is paced. Defaults to "linear".'),
});

const FovClearShot = z.object({
  kind: z.literal('fov_clear').describe('Put the field of view back to the player’s own setting.'),
  seconds: Seconds.describe('How long it takes to return.'),
});

const ShakeShot = z.object({
  kind: z.literal('shake').describe('Shake the camera.'),
  intensity: z.number().min(0).max(4).describe('How hard. Around 0.6 reads as a rumble; 4 is violent.'),
  seconds: Seconds.describe('How long the shake lasts.'),
  type: z
    .enum(['positional', 'rotational'])
    .optional()
    .describe('"positional" jolts the camera, "rotational" rocks it. Defaults to positional.'),
});

const FadeShot = z.object({
  kind: z.literal('fade').describe('Fade the screen to a colour and back.'),
  color: Colour.describe('The colour to fade to. Black is the usual one.'),
  in: z.number().min(0).max(FADE_MAX_SECONDS).describe('Seconds to reach the colour. At most 10.'),
  hold: z.number().min(0).max(FADE_MAX_SECONDS).describe('Seconds to stay on it. At most 10.'),
  out: z.number().min(0).max(FADE_MAX_SECONDS).describe('Seconds to come back. At most 10.'),
});

const WatchShot = z.object({
  kind: z.literal('watch').describe('Hold the camera still and turn it to follow something, like a security camera.'),
  target: TargetSelector,
});

const RideShot = z.object({
  kind: z.literal('ride').describe('Attach the camera to something so it travels with it, like a helmet camera.'),
  target: TargetSelector,
});

export const Shot = z.discriminatedUnion('kind', [
  MoveShot,
  HoldShot,
  FovShot,
  FovClearShot,
  ShakeShot,
  FadeShot,
  WatchShot,
  RideShot,
]);

/**
 * Every shot except `hold`.
 *
 * A hold is not a thing the camera does; it is time passing between two things it does. On its
 * own it would send no command at all, so a tool that takes one shot and performs it has
 * nothing to perform - which is a question worth refusing rather than answering with silence.
 */
export const InstantShot = z.discriminatedUnion('kind', [
  MoveShot,
  FovShot,
  FovClearShot,
  ShakeShot,
  FadeShot,
  WatchShot,
  RideShot,
]);

export type ShotValue = z.infer<typeof Shot>;

export const Timeline = z.object({
  shots: z
    .array(Shot)
    .min(1)
    .max(256)
    .describe('The shots, in order. Each starts when the one before it finishes.'),
  follow: z
    .boolean()
    .optional()
    .describe(
      'Bring the player along to each shot’s end position. The free camera does not load chunks, so without this the camera can arrive somewhere the game has not loaded and film nothing. Defaults to true.'
    ),
  filming: z
    .boolean()
    .optional()
    .describe('Hide the HUD and take away movement, look, jump and sneak before the first shot. Defaults to true.'),
  restore: z
    .boolean()
    .optional()
    .describe('Put the camera, zoom, shake, HUD and every control back after the last shot. Defaults to true.'),
});

export interface CompiledStep {
  /** Ticks from the start of the timeline. 0 is the moment the add-on receives it. */
  readonly tick: number;
  readonly commands: readonly string[];
}

/**
 * One command, and the tick it runs on.
 *
 * The unit a timeline is cut into when it is sent to the add-on, and the reason it is this
 * small rather than a whole step. Measured on Education Edition: a `/scriptevent` command line
 * of 281 characters arrives and one of 481 does not - and going over does not merely lose the
 * request, it stops the connection answering anything at all. The 481-character attempt killed
 * every later request in the same session, which is how the ceiling was found.
 *
 * A step is far too coarse to cut on against a budget that small. `restore` alone is sixteen
 * commands, about 670 characters, and no part could ever hold it; a splitter that can only cut
 * between steps would have to send it whole, and sending it whole kills the connection every
 * time. Cut by command and any split point is legal.
 */
export type TimelineEntry = readonly [tick: number, command: string];

/** A timeline as entries, in the order they run. */
export function flattenSteps(steps: readonly CompiledStep[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const step of steps) for (const command of step.commands) entries.push([step.tick, command]);
  return entries;
}

/**
 * Entries back into steps.
 *
 * Consecutive entries on the same tick become one step, which is what makes a split *inside* a
 * step invisible: the parts are joined in order and regrouped, so where the cut fell does not
 * survive into what gets played. Order within a tick is preserved, and has to be - `follow`
 * puts a teleport before the camera move, and swapping them films the place the camera just
 * left.
 *
 * The add-on does the same thing in five lines. This copy exists so the round trip can be
 * tested without a game.
 */
export function regroupEntries(entries: readonly TimelineEntry[]): CompiledStep[] {
  const steps: CompiledStep[] = [];
  for (const [tick, command] of entries) {
    const last = steps[steps.length - 1];
    if (last && last.tick === tick) {
      steps[steps.length - 1] = { tick, commands: [...last.commands, command] };
    } else {
      steps.push({ tick, commands: [command] });
    }
  }
  return steps;
}

export interface CompiledTimeline {
  readonly steps: readonly CompiledStep[];
  readonly totalTicks: number;
  readonly shotCount: number;
  /** The seconds the caller asked for, before the tick grid. */
  readonly requestedSeconds: number;
  /** The seconds it will actually take. Differs from the above when a shot did not land on a tick. */
  readonly roundedSeconds: number;
}

/**
 * Everything a take has to undo, in order.
 *
 * Shared with `camera.reset` so that "put it back" means one thing: a take that ends and a
 * person who gives up partway should leave the game in the same state, and two lists would
 * eventually disagree about which.
 *
 * All eleven controls, not only the four `filming` takes away. A sequence that restores
 * exactly what it disabled leaves anything an earlier take switched off still switched off,
 * and the player is then mysteriously unable to jump.
 */
export const RESTORE_COMMANDS: readonly string[] = [
  'camera @s clear',
  'camera @s fov_clear',
  'camera @s detach_from_entity',
  'camerashake stop @s',
  'hud @s reset all',
  ...INPUT_IDS.map((id) => `inputpermission set @s ${id} enabled`),
];

/** The camera commands for one shot, and how many ticks it occupies. */
export function compileShot(shot: ShotValue): { commands: string[]; ticks: number } {
  switch (shot.kind) {
    case 'move': {
      const ticks = ticksFor(shot.seconds);
      // The game is told the rounded duration, not the asked-for one, so its interpolation and
      // the add-on's tick count finish together. See the note at the top.
      const pacing = ticks === 0 ? '' : `ease ${num(ticks / TICKS_PER_SECOND)} ${shot.ease ?? 'in_out_sine'} `;
      const aim =
        shot.facing !== undefined
          ? ` facing ${num(shot.facing.x)} ${num(shot.facing.y)} ${num(shot.facing.z)}`
          : shot.rot !== undefined
            ? ` rot ${num(shot.rot.pitch)} ${num(shot.rot.yaw)}`
            : '';
      return {
        commands: [
          `camera @s set minecraft:free ${pacing}pos ${num(shot.pos.x)} ${num(shot.pos.y)} ${num(shot.pos.z)}${aim}`,
        ],
        ticks,
      };
    }

    case 'hold':
      // No command at all. The camera stays where the previous shot left it, which is what a
      // held frame is, and sending anything would restate a position the game already has.
      return { commands: [], ticks: ticksFor(shot.seconds) };

    case 'fov': {
      const ticks = ticksFor(shot.seconds);
      return {
        commands: [
          `camera @s fov_set ${num(shot.degrees)} ${num(ticks / TICKS_PER_SECOND)} ${shot.ease ?? 'linear'}`,
        ],
        ticks,
      };
    }

    case 'fov_clear': {
      const ticks = ticksFor(shot.seconds);
      return {
        commands: [`camera @s fov_clear ${num(ticks / TICKS_PER_SECOND)} linear`],
        ticks,
      };
    }

    case 'shake': {
      const ticks = ticksFor(shot.seconds);
      return {
        commands: [
          `camerashake add @s ${num(shot.intensity)} ${num(ticks / TICKS_PER_SECOND)} ${shot.type ?? 'positional'}`,
        ],
        ticks,
      };
    }

    case 'fade': {
      // Each stage lands on the tick grid separately, so the three numbers the game is given
      // add up to exactly the time the timeline will wait.
      const stages = [ticksFor(shot.in), ticksFor(shot.hold), ticksFor(shot.out)];
      const seconds = stages.map((t) => num(t / TICKS_PER_SECOND));
      return {
        commands: [
          `camera @s fade time ${seconds[0]} ${seconds[1]} ${seconds[2]} ` +
            `color ${shot.color.red} ${shot.color.green} ${shot.color.blue}`,
        ],
        ticks: stages[0]! + stages[1]! + stages[2]!,
      };
    }

    case 'watch':
      // `set free` first: target_entity only means anything once the camera is detached from
      // the player, and a camera still in first person ignores it silently.
      return {
        commands: ['camera @s set minecraft:free', `camera @s target_entity ${shot.target}`],
        ticks: 0,
      };

    case 'ride':
      return {
        commands: ['camera @s set minecraft:follow_orbit', `camera @s attach_to_entity ${shot.target}`],
        ticks: 0,
      };
  }
}

/** How long one shot occupies the clock, in the caller's own seconds. */
function requestedSecondsOf(shot: ShotValue): number {
  if (shot.kind === 'fade') return shot.in + shot.hold + shot.out;
  if (shot.kind === 'watch' || shot.kind === 'ride') return 0;
  return shot.seconds;
}

/**
 * Turns shots into the flat timeline the add-on plays.
 *
 * Parses its own input rather than trusting the caller, so the rules hold whether a timeline
 * arrived through the tool schema or straight from a test.
 */
export function compileTimeline(input: unknown): CompiledTimeline {
  const timeline = Timeline.parse(input);
  const follow = timeline.follow ?? true;
  const filming = timeline.filming ?? true;
  const restore = timeline.restore ?? true;

  const steps: CompiledStep[] = [];
  const at = (tick: number, commands: readonly string[]): void => {
    if (commands.length === 0) return;
    const last = steps[steps.length - 1];
    if (last && last.tick === tick) {
      steps[steps.length - 1] = { tick, commands: [...last.commands, ...commands] };
      return;
    }
    steps.push({ tick, commands });
  };

  if (filming) {
    at(0, [
      'hud @s hide all',
      ...FILMING_INPUTS.map((id) => `inputpermission set @s ${id} disabled`),
    ]);
  }

  let tick = 0;
  let requestedSeconds = 0;

  for (const shot of timeline.shots) {
    const { commands, ticks } = compileShot(shot);

    // The teleport goes to the shot's *end* position: the start was already loaded by whatever
    // came before. What this does not cover is the ground the camera passes over on the way,
    // so a long sweep may still need world.load_area - said in the tool's description rather
    // than guessed at here.
    const carry = follow && shot.kind === 'move'
      ? [`tp @s ${num(shot.pos.x)} ${num(shot.pos.y)} ${num(shot.pos.z)}`]
      : [];

    at(tick, [...carry, ...commands]);
    tick += ticks;
    requestedSeconds += requestedSecondsOf(shot);
  }

  if (restore) at(tick, RESTORE_COMMANDS);

  return {
    steps,
    totalTicks: tick,
    shotCount: timeline.shots.length,
    requestedSeconds: num(requestedSeconds),
    roundedSeconds: num(tick / TICKS_PER_SECOND),
  };
}
