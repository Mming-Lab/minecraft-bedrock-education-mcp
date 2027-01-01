/**
 * Comparing a plan with what is standing.
 *
 * The plan knows every position it covers, so only the parts of the world that hold some of it
 * are read. Three answers are kept apart that are easy to run together: a block that is wrong,
 * a block nobody could read, and a block nobody tried to.
 */

import { z } from 'zod';
import type { Position } from '../geometry/index.js';
import type { PlanGroup } from '../plan/materials.js';
import { indexOf } from '../world/layers.js';
import { requirePlan } from './plan.js';
import { BlockCoordinate, defineTool } from './types.js';
import { Dimension, ReadDimension, readBlocks, type WorldBridge } from './world.js';

/** How many 16x16x16 sections one call reads. */
export const MAX_SECTIONS = 64;
/** How many of those are asked for at once. */
const READS_AT_ONCE = 4;
const MAX_KINDS = 10;
const MAX_EXAMPLES = 20;

const shortName = (id: string): string => id.replace(/^minecraft:/, '');

interface Expected {
  readonly position: Position;
  readonly block: string;
}

/** The plan cut along the lines the world is divided by, in a fixed order. */
function sectionsOf(groups: readonly PlanGroup[]): Expected[][] {
  const sections = new Map<string, Expected[]>();
  for (const group of groups) {
    const block = shortName(group.block.id);
    for (const position of group.positions) {
      const key = `${position.x >> 4},${position.y >> 4},${position.z >> 4}`;
      const section = sections.get(key);
      if (section) section.push({ position, block });
      else sections.set(key, [{ position, block }]);
    }
  }
  const at = (section: Expected[]) => section[0]!.position;
  return [...sections.values()].sort(
    (a, b) => (at(a).x >> 4) - (at(b).x >> 4) || (at(a).z >> 4) - (at(b).z >> 4) || (at(a).y >> 4) - (at(b).y >> 4)
  );
}

/** At most `count` of them, evenly spread from the first to the last. */
function spread<T>(all: readonly T[], count: number): T[] {
  if (all.length <= count) return [...all];
  return Array.from({ length: count }, (_, i) => all[Math.round((i * (all.length - 1)) / (count - 1))]!);
}

export const planVerify = (bridge: WorldBridge) =>
  defineTool({
    name: 'plan.verify',
    title: 'Check a build against its plan',
    description: [
      'Compare a plan with what is actually standing, block by block, and report what is missing or different and where. It changes nothing.',
      'Use it after building: a build tool reports that commands were sent, and this reports whether the blocks are there.',
      'matches is true only when every block was looked at and is right, and null when nothing wrong was seen but part was not looked at.',
      `A large plan is sampled: at most ${MAX_SECTIONS} sections of 16x16x16 are read, spread evenly over it.`,
      'It compares block names and not states, so a staircase facing the wrong way counts as right; check one with world.get_block. The game stores some blocks under another name than they were asked for by, which shows up as a difference — judge those by the pair of names.',
      'Needs the add-on, and the player must be in the dimension that was built in, or name it.',
      'Do NOT use it to look for blocks that should not be there: it only looks where the plan has blocks. Use world.read_region for that.',
    ].join(' '),
    inputSchema: {
      planId: z.string().describe('The planId from a build.* or plan.* result.'),
      dimension: Dimension,
    },
    outputSchema: {
      matches: z.boolean().nullable().describe('True, false, or null when not everything could be looked at.'),
      dimension: ReadDimension,
      totalBlocks: z.number().int().describe('Blocks in the plan.'),
      checkedBlocks: z.number().int().describe('How many of them were read.'),
      correct: z.number().int(),
      missing: z.number().int().describe('Found to be air where the plan has a block.'),
      different: z.number().int().describe('Found to be some other block.'),
      unread: z.number().int().describe('Tried and could not be read, usually in chunks that are not loaded. Not known to be wrong.'),
      differences: z
        .array(z.object({ expected: z.string(), found: z.string(), count: z.number().int() }))
        .describe(`The ${MAX_KINDS} commonest kinds of fault.`),
      examples: z
        .array(z.object({ position: z.object(BlockCoordinate.shape), expected: z.string(), found: z.string() }))
        .describe(`Where the first ${MAX_EXAMPLES} are.`),
      advice: z.string().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async ({ planId, dimension }) => {
      const plan = requirePlan(planId);
      const sections = sectionsOf(plan.groups);
      const chosen = spread(sections, MAX_SECTIONS);
      const found: (readonly (string | null)[] | Error)[] = new Array(chosen.length);

      const read = async (index: number, where: string | undefined): Promise<string> => {
        const [min, max] = corners(chosen[index]!);
        const region = await readBlocks(bridge, min, max, where);
        found[index] = chosen[index]!.map(
          ({ position }) =>
            region.blocks[indexOf(region.size, position.x - min.x, position.y - min.y, position.z - min.z)] ?? null
        );
        return region.dimension;
      };

      // The first alone. It says which dimension this is, which the rest then name, and if
      // there is nobody to ask there is no point in asking sixty times more.
      const where = await read(0, dimension);
      let next = 1;
      const worker = async (): Promise<void> => {
        while (next < chosen.length) {
          const index = next++;
          await read(index, where).catch((error: unknown) => {
            found[index] = error instanceof Error ? error : new Error(String(error));
          });
        }
      };
      await Promise.all(Array.from({ length: READS_AT_ONCE }, worker));

      let [correct, missing, different, unread] = [0, 0, 0, 0];
      const kinds = new Map<string, { expected: string; found: string; count: number }>();
      const examples: { position: Position; expected: string; found: string }[] = [];
      let failure: Error | null = null;
      chosen.forEach((section, index) => {
        const blocks = found[index]!;
        if (blocks instanceof Error) {
          failure ??= blocks;
          unread += section.length;
          return;
        }
        section.forEach(({ position, block: expected }, i) => {
          const block = blocks[i];
          if (block === null || block === undefined) {
            unread++;
            return;
          }
          const actual = shortName(block);
          if (actual === expected) {
            correct++;
            return;
          }
          if (actual === 'air') missing++;
          else different++;
          const key = `${expected}>${actual}`;
          const kind = kinds.get(key) ?? { expected, found: actual, count: 0 };
          kind.count++;
          kinds.set(key, kind);
          if (examples.length < MAX_EXAMPLES) examples.push({ position, expected, found: actual });
        });
      });

      const totalBlocks = plan.positions.length;
      const checkedBlocks = correct + missing + different;
      const advice: string[] = [];
      if (chosen.length < sections.length) {
        advice.push(
          `Only ${checkedBlocks} of ${totalBlocks} blocks were looked at, spread over the whole plan. To check all of it, cut it up with plan.slice and verify each piece.`
        );
      }
      if (failure !== null) advice.push(`Part of it could not be read: ${(failure as Error).message}`);
      else if (unread > 0) {
        advice.push(`${unread} blocks are in chunks that are not loaded. Load the place with world.load_area, or go there, and check again.`);
      }

      return {
        matches: missing + different > 0 ? false : checkedBlocks < totalBlocks ? null : true,
        dimension: where,
        totalBlocks,
        checkedBlocks,
        correct,
        missing,
        different,
        unread,
        differences: [...kinds.values()].sort((a, b) => b.count - a.count).slice(0, MAX_KINDS),
        examples,
        advice: advice.length > 0 ? advice.join(' ') : null,
      };
    },
  });

/** The tightest box around a section's blocks. */
function corners(section: readonly Expected[]): [Position, Position] {
  const min = { ...section[0]!.position };
  const max = { ...min };
  for (const { position } of section) {
    for (const axis of ['x', 'y', 'z'] as const) {
      min[axis] = Math.min(min[axis], position[axis]);
      max[axis] = Math.max(max[axis], position[axis]);
    }
  }
  return [min, max];
}
