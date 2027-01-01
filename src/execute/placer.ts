/**
 * Turning computed positions into blocks that are actually in the world.
 *
 * Until now the building tools stopped one step short: they worked out which positions a
 * shape covers, summarised it, and returned. Nothing was ever placed. A model calling
 * `build.sphere` got a confident report of a sphere that did not exist.
 *
 * This is that step. Positions go through the box packer, each box becomes one `/fill`, and
 * the fills go out over the socket.
 *
 * ## What counts as a failure, and what does not
 *
 * Bedrock's `statusCode` is not a verdict. `0 blocks filled` is negative and means the fill
 * ran and matched nothing; `that block cannot be placed` is negative and means the block was
 * already there. Of seventeen commands in an earlier corpus, eight looked refused and exactly
 * one was a real syntax error. Treating a negative code as an error would report successful
 * builds as failures.
 *
 * Reading the message instead is worse, not better: the game answers in the client's language,
 * and this one is Japanese. `testforblock` was abandoned for exactly that reason.
 *
 * So nothing here judges. What is reported is what happened - how many commands went out, how
 * many the game answered negatively, and what it said - and the tool description points at
 * `world.read_region` for the question of whether the thing is actually there. That is now a
 * real answer rather than a deflection: reading the world is a tool the model has.
 *
 * ## Why the sending is capped
 *
 * A hundred `execute if block` commands in flight came back in 774ms with nothing lost, which
 * is the only measurement there is. 64 is under it, and unbounded is not an option: a
 * radius-32 sphere is thousands of positions, and a failure mode where the game silently drops
 * commands under load would be indistinguishable from a shape that built wrong.
 */

import type { CommandOutcome, CommandRunner } from '../bridge/index.js';
import { buildFillCommand, needsSupport, optimizeToBoxes, type BlockSpec, type Box } from '../commands/index.js';
import { ORDINARY_HEIGHTS, type Position } from '../geometry/index.js';
import { piecesAround, type UndoAvailability } from '../undo/history.js';
import { MAX_IN_FLIGHT, runAll } from './run-all.js';

export { MAX_IN_FLIGHT };

export type { CommandOutcome, CommandRunner };

export interface PlacementReport {
  /** Distinct positions the shape covers. */
  readonly blockCount: number;
  /** How many `/fill` commands it packed down to. */
  readonly commandCount: number;
  /** Commands that never reached the game at all. These are unambiguous failures. */
  readonly unsent: readonly { readonly commandLine: string; readonly reason: string }[];
  /**
   * Commands the game answered with a negative code.
   *
   * Reported, not judged: most of these are ordinary outcomes. A caller that wants to know
   * whether the blocks are there should read them.
   */
  readonly negative: readonly {
    readonly commandLine: string;
    readonly statusCode: number;
    readonly statusMessage: string;
  }[];
  /** Something the caller should know that no single command says. */
  readonly note: string | null;
  /** Which dimension it went into: the player's. Null when that could not be read. */
  readonly dimension: string | null;
  /** Whether build.undo can take it back. */
  readonly undo: UndoAvailability;
}

/** The `/fill` commands a shape becomes, without sending them. Exported for tests and dry runs. */
export function commandsFor(
  positions: readonly Position[],
  block: BlockSpec | string
): { commands: string[]; boxes: readonly Box[]; blockCount: number } {
  const { boxes, blockCount } = optimizeToBoxes(positions);
  const commands = boxes.map((box) => buildFillCommand(box.from, box.to, block));
  return { commands, boxes, blockCount };
}

/**
 * Places a shape, and reports what the game said about it.
 *
 * Throws only when nothing could be sent at all - which is what "Minecraft is not connected"
 * looks like, and is worth an error because there is a specific thing the person can do about
 * it. A build that partly landed comes back as a report instead, since the caller needs to
 * know which part.
 */
export async function placeBlocks(
  runner: CommandRunner,
  positions: readonly Position[],
  block: BlockSpec | string
): Promise<PlacementReport> {
  return placeGroups(runner, [{ block, positions }]);
}

/** What the nether and the end both have. The end goes higher, which is then asked about. */
const ORDINARY_ELSEWHERE = { min: 0, max: 127 };

/**
 * Refuses a build that leaves the world, and says so when it cannot tell.
 *
 * Only a shape outside the ordinary heights is worth a question, because asking is a round trip
 * and, with no add-on, four seconds of waiting for nobody. Refused whole rather than clipped:
 * a fill that crosses the edge is refused by the game in one piece, so what would be missing
 * is not just the part outside.
 */
async function checkHeights(
  runner: CommandRunner,
  groups: readonly BlockGroup[],
  dimension: string | null
): Promise<string | null> {
  const outside = (limits: { readonly min: number; readonly max: number }): number => {
    let count = 0;
    for (const group of groups) {
      for (const { y } of group.positions) if (y < limits.min || y > limits.max) count++;
    }
    return count;
  };

  const ordinary = dimension === null || dimension === 'overworld' ? ORDINARY_HEIGHTS : ORDINARY_ELSEWHERE;
  const unusual = outside(ordinary);
  if (unusual === 0) return null;

  // A bridge that cannot answer is not a reason to refuse: the building may well be possible.
  const limits = (await runner.heightLimits?.(dimension).catch(() => null)) ?? null;
  if (limits === null) {
    return (
      `${unusual} blocks are outside the ordinary heights, y=${ordinary.min} to ${ordinary.max}. ` +
      'Whether this world goes that far could not be checked, because that needs an up-to-date add-on. Read the place back before calling it built.'
    );
  }

  const lost = outside(limits);
  if (lost === 0) return null;
  throw new Error(
    `${dimension === null ? 'this world' : `the ${dimension}`} runs from y=${limits.min} to y=${limits.max}, and ${lost} blocks of this would be outside it. ` +
      'Nothing was placed. Move it, or make it shorter.'
  );
}

/** One block and the positions it goes in. A shape has one of these; a layer grid has many. */
export interface BlockGroup {
  readonly block: BlockSpec | string;
  readonly positions: readonly Position[];
}

/** The fills one set of groups becomes, ready to send as a single wave. */
function waveFor(groups: readonly BlockGroup[]): { commands: string[]; blockCount: number } {
  const commands: string[] = [];
  let blockCount = 0;
  for (const group of groups) {
    if (group.positions.length === 0) continue;
    const packed = commandsFor(group.positions, group.block);
    // One at a time: spreading a long enough list into a call overflows the stack.
    for (const command of packed.commands) commands.push(command);
    blockCount += packed.blockCount;
  }
  return { commands, blockCount };
}

/**
 * Places several blocks at once.
 *
 * The commands are collected across every group before any are sent, so the cap on commands
 * in flight applies to the whole build rather than to each block in turn. A layer grid with
 * twelve kinds of block would otherwise send twelve small batches one after another, and the
 * round trips, not the commands, are what the time goes on.
 *
 * ## Except that what hangs on something goes last
 *
 * Grouping is by block, and the sending is concurrent, so a wall and the ladders on it used to
 * race. Whichever won, the fills both reported success - the ladder was written, and then the
 * wall arriving behind it knocked it off. Nothing in the result could notice, because from
 * here the position was filled.
 *
 * So the groups go out in two waves: everything that holds something up, and then everything
 * that hangs on it. Two waves rather than one group at a time, because the cost here is round
 * trips and a per-group sequence would pay twelve of them to fix a problem that needs one.
 * See `commands/attachment.ts` for which blocks wait, and why that list leans toward leaving a
 * block out.
 *
 * Overlaps are already resolved before anything reaches here - each position belongs to exactly
 * one group - so reordering the waves cannot change which block ends up where.
 */
export async function placeGroups(
  runner: CommandRunner,
  groups: readonly BlockGroup[],
  tool = 'a build'
): Promise<PlacementReport> {
  const { undo: history } = runner;
  const send = () => sendGroups(runner, groups);
  const place = async (): Promise<PlacementReport> => {
    const dimension = (await runner.dimension?.()) ?? null;
    const note = await checkHeights(runner, groups, dimension);
    if (history === undefined) return { ...(await send()), note, dimension, undo: NO_HISTORY };

    const blockCount = groups.reduce((total, group) => total + group.positions.length, 0);
    const { value, undo } = await history.around({ tool, blockCount, dimension, pieces: piecesAround(groups) }, send);
    return { ...value, note, dimension, undo };
  };
  return history === undefined ? place() : history.exclusive(place);
}

const NO_HISTORY: UndoAvailability = { available: false, reason: 'this connection keeps no history.' };

async function sendGroups(
  runner: CommandRunner,
  groups: readonly BlockGroup[]
): Promise<Pick<PlacementReport, 'blockCount' | 'commandCount' | 'unsent' | 'negative'>> {
  const supporting: BlockGroup[] = [];
  const hanging: BlockGroup[] = [];
  for (const group of groups) {
    (needsSupport(group.block) ? hanging : supporting).push(group);
  }

  const first = waveFor(supporting);
  // Awaited before the second wave is built, which is the whole point: the game has answered
  // for every supporting fill before a single ladder is sent.
  const firstResults = await runAll(runner, first.commands);

  const second = waveFor(hanging);
  const secondResults = await runAll(runner, second.commands);

  const commands = [...first.commands, ...second.commands];
  const results = [...firstResults, ...secondResults];
  const blockCount = first.blockCount + second.blockCount;

  const unsent: { commandLine: string; reason: string }[] = [];
  const negative: { commandLine: string; statusCode: number; statusMessage: string }[] = [];

  results.forEach((result, index) => {
    const commandLine = commands[index]!;
    if (result instanceof Error) {
      unsent.push({ commandLine, reason: result.message });
      return;
    }
    if (result.statusCode < 0) {
      negative.push({ commandLine, statusCode: result.statusCode, statusMessage: result.statusMessage });
    }
  });

  // Everything failed to send: that is not a partly-built shape, it is a missing connection,
  // and saying so once beats handing back a report of nothing having happened.
  if (unsent.length === commands.length && commands.length > 0) {
    throw new Error(unsent[0]!.reason);
  }

  return { blockCount, commandCount: commands.length, unsent, negative };
}
