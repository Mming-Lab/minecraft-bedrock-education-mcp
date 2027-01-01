/**
 * Looking at what a student built, and declining to mark it.
 *
 * These are the tools the reading half was for. Symmetry is a Year 6 arithmetic topic in Japan
 * - 線対称 and 点対称, by those names - and reflecting or rotating a figure is Year 7. Minecraft
 * Education ships a symmetry lesson of its own. All of it was out of reach while the server
 * could place blocks and not see them.
 *
 * ## Facts, not marks
 *
 * Neither tool returns a score, a verdict, or the word "symmetric". They return how many pairs
 * were compared, how many matched, and the coordinates of the ones that did not.
 *
 * A mark out of ten collapses two different situations into one number: a child who tried to
 * mirror a castle and slipped, and a child who built a deliberately lopsided one. Only the
 * first wants correcting, and nothing in the blocks distinguishes them - the difference is in
 * what the child meant, which a teacher can ask about and a tool cannot. A mark also ends the
 * conversation it should have opened.
 *
 * So the model gets the numbers and says something useful with them. Whether 121 out of 128
 * "counts" depends on whether this is the first lesson on the topic or a check of careful
 * construction work, and that is the teacher's call.
 *
 * ## What must not be built on top of this
 *
 * Ranking students against each other. Each call looks at one region, and nothing here
 * compares two. A teacher may of course look at several results; the tool will not do the
 * comparing for them.
 */

import { z } from 'zod';
import { measureComposition, measureSymmetry, type SymmetryKind } from '../world/measure.js';
import { Dimension, ReadDimension, readRegion, type WorldBridge } from './world.js';
import { BlockCoordinate, defineTool, type AnyToolDefinition } from './types.js';

const SymmetryResultSchema = z.object({
  applicable: z
    .boolean()
    .describe('False when the region\'s shape rules this kind out — a quarter turn needs a square footprint.'),
  comparedPairs: z.number().int(),
  matchingPairs: z.number().int(),
  mismatchCount: z.number().int(),
  matchRatio: z.number().nullable().describe('matchingPairs / comparedPairs, or null when nothing was compared.'),
  indeterminatePairs: z
    .number()
    .int()
    .describe('Pairs where one side was never read. Counted apart from matches and mismatches, never as either.'),
  mismatches: z
    .array(
      z.object({
        a: z.object(BlockCoordinate.shape),
        aBlock: z.string(),
        b: z.object(BlockCoordinate.shape),
        bBlock: z.string(),
      })
    )
    .describe('Where the two halves disagree, up to maxMismatches. Use these to point at the spot rather than at the total.'),
});

const KINDS: readonly SymmetryKind[] = ['mirror_x', 'mirror_z', 'rotate_180', 'rotate_90'];

export const assessSymmetryTool = (bridge: WorldBridge) =>
  defineTool({
    name: 'assess.symmetry',
    title: 'Measure how symmetric a build is',
    description: [
      'Compare a region with itself mirrored east-west, mirrored north-south, and turned by a half and a quarter turn. Reports how many block pairs matched and where they did not.',
      'Use it for lessons on symmetry, reflection and rotation.',
      'It gives no verdict and no score: a mismatch may be a slip or a deliberate design. Report the figures and positions and let the teacher judge.',
      'A quarter turn needs a square footprint; otherwise it has applicable: false.',
      'Pairs in unloaded chunks are counted as indeterminate, not as mismatches. If indeterminatePairs is above 0, use world.load_area, measure again, then world.unload_area.',
      'Block states are not compared.',
      'Do NOT use this to compare two students.',
    ].join(' '),
    inputSchema: {
      corner1: BlockCoordinate.describe('One corner of the build.'),
      corner2: BlockCoordinate.describe('The opposite corner. Order does not matter.'),
      maxMismatches: z
        .number()
        .int()
        .min(1)
        .max(200)
        .describe('How many disagreeing pairs to list. mismatchCount is the true total either way. Defaults to 50.')
        .optional(),
      dimension: Dimension,
    },
    outputSchema: {
      region: z.object({
        origin: z.object(BlockCoordinate.shape),
        size: z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() }),
      }),
      dimension: ReadDimension,
      unknown: z.number().int().describe('Blocks in the region that were never read.'),
      mirror_x: SymmetryResultSchema.describe('Reflected east-west, about the middle of the box.'),
      mirror_z: SymmetryResultSchema.describe('Reflected north-south.'),
      rotate_180: SymmetryResultSchema.describe('Turned half a turn about the vertical axis — point symmetry.'),
      rotate_90: SymmetryResultSchema.describe('Turned a quarter turn. Square footprints only.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async ({ corner1, corner2, maxMismatches, dimension }) => {
      const region = await readRegion(bridge, corner1, corner2, dimension);
      const options = maxMismatches === undefined ? {} : { maxMismatches };
      const measured = Object.fromEntries(
        KINDS.map((kind) => [kind, measureSymmetry(region, kind, options)])
      ) as Record<SymmetryKind, ReturnType<typeof measureSymmetry>>;

      return {
        region: { origin: region.origin, size: region.size },
        dimension: region.dimension,
        unknown: region.unknown,
        ...measured,
      };
    },
  });

export const assessCompositionTool = (bridge: WorldBridge) =>
  defineTool({
    name: 'assess.composition',
    title: 'Count what a build is made of',
    description: [
      'Report a build\'s dimensions, footprint, how many blocks are solid, how much of the box is air, and how many of each block it used.',
      'Use it for lessons on volume, and to check whether a build used the materials asked for.',
      'It gives the proportion of air, not a verdict on whether the build is hollow.',
      'complete: false means part was in an unloaded chunk and the counts fall short. Use world.load_area and measure again rather than reporting them.',
      'Do NOT use this to compare or rank students.',
    ].join(' '),
    inputSchema: {
      corner1: BlockCoordinate.describe('One corner of the build.'),
      corner2: BlockCoordinate.describe('The opposite corner. Order does not matter.'),
      dimension: Dimension,
    },
    outputSchema: {
      region: z.object({
        origin: z.object(BlockCoordinate.shape),
        size: z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int() }),
      }),
      dimension: ReadDimension,
      footprintArea: z.number().int().describe('size.x × size.z — the base area.'),
      boundingVolume: z.number().int().describe('The whole box, air included.'),
      filledCount: z.number().int().describe('Blocks that are neither air nor unread.'),
      airCount: z.number().int(),
      airRatio: z.number().nullable().describe('Air as a proportion of what was read.'),
      unknown: z.number().int(),
      complete: z.boolean().describe('False means part of the region was never read.'),
      blockCounts: z
        .array(z.object({ block: z.string(), count: z.number().int() }))
        .describe('Commonest first.'),
      distinctBlockTypes: z.number().int(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async ({ corner1, corner2, dimension }) => {
      const region = await readRegion(bridge, corner1, corner2, dimension);
      return {
        region: { origin: region.origin, size: region.size },
        dimension: region.dimension,
        ...measureComposition(region),
      };
    },
  });

export function assessTools(bridge: WorldBridge): AnyToolDefinition[] {
  return [assessSymmetryTool(bridge), assessCompositionTool(bridge)] as unknown as AnyToolDefinition[];
}
