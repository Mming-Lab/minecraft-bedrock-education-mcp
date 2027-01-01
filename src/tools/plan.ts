/**
 * Looking at a shape before it exists.
 *
 * Every other way of checking a build costs a round trip through the game. `world.read_region`
 * reads 4096 blocks in about four seconds, so confirming a radius-32 sphere is roughly five
 * minutes of reads - and it can only be done after the blocks are placed, which is after the
 * mistake is in the world.
 *
 * The server already knows the answer. A shape tool computes every position before it packs
 * them into `/fill` commands; those positions are now kept, and drawing them takes about
 * fifty milliseconds regardless of size. That is the difference between a check a model can
 * run on every attempt and one it runs once and hopes.
 *
 * D-14 recorded that the layer grid's real advantage over geometry was that *the writing is
 * the picture* - a model could see its own mistake before sending it. This gives geometry the
 * same property without giving up the compression: a radius-32 sphere is six numbers going
 * out and a 2.4 kilobyte drawing coming back, where the grid would be 137,065 characters.
 *
 * It draws the plan, not the world. Anything already standing where the shape will go is not
 * in the picture, and neither is terrain. "Will this collide with something" is a different
 * question and `world.read_region` is the tool for it.
 */

import { z } from 'zod';

import { MAX_STORED_POSITIONS, getPlan, storePlan, type StoredPlan } from '../plan/store.js';
import { union, difference, intersection, shell, slice, translate } from '../plan/ops.js';
import type { Position } from '../geometry/core.js';
import { mainBlock, repaint, shareOut, type PlanGroup } from '../plan/materials.js';
import { placeGroups } from '../execute/placer.js';
import { renderPlan } from '../render/png.js';
import type { CommandRunner } from '../bridge/index.js';
import { planVerify } from './verify.js';
import type { WorldBridge } from './world.js';
import {
  NOTHING_SENT,
  reportSending,
  BlockOffset,
  AxisSchema,
  BlockCoordinate,
  BlockId,
  BlockStates,
  BuildOutcome,
  DryRunFlag,
  IMAGE_CONTENT,
  defineTool,
  summariseBuild,
  type AnyToolDefinition,
} from './types.js';

const VIEWS = ['front', 'side', 'top'] as const;

/**
 * The plan, or the one thing worth saying about a plan that is not there.
 *
 * A plan that aged out and one that never existed are the same answer, because the caller does
 * the same thing about both. Shared because three tools need to say it and a message that
 * drifts between them teaches three different things about the same situation.
 */
export function requirePlan(planId: string): StoredPlan {
  const plan = getPlan(planId);
  if (plan) return plan;
  throw new Error(
    `no plan ${JSON.stringify(planId)}. Plans are kept for a while and then dropped — ` +
      'call the build tool again, with dryRun set if you do not want it placed yet, and use the planId it returns.'
  );
}

export const planPreview = defineTool({
  name: 'plan.preview',
  title: 'Draw a plan',
  description: [
    'Draw a shape you have worked out, as a picture, without touching the world.',
    'Pass the planId that came back from any build.* call. Set dryRun on that call to work the shape out without placing it, look at the drawing, and only build once it is the shape you meant.',
    'The picture is an orthographic elevation with nearer blocks drawn lighter — no perspective, no textures. It answers "is this the shape I intended", which the parameters cannot, and deliberately not "does this look good".',
    'It draws the plan and nothing else. Terrain and anything already standing there are not in it, so it cannot tell you whether the shape will collide with something — read the region with world.read_region for that.',
    'Do NOT use this to check what is in the world. It has never looked at the world; it draws the positions the shape function computed.',
  ].join(' '),
  inputSchema: {
    planId: z
      .string()
      .describe('The planId from a build.* result. Plans age out, so draw it in the same session that made it.'),
    view: z
      .enum(VIEWS)
      .describe(
        'front looks north from the south (east to the right). side looks west from the east (south to the right). top looks down (east right, north up).'
      )
      .optional(),
    size: z
      .number()
      .int()
      .min(64)
      .max(512)
      .describe('Width and height of the picture in pixels. Default 256.')
      .optional(),
  },
  outputSchema: {
    planId: z.string(),
    view: z.enum(VIEWS),
    shape: z.string().describe('Which tool made the plan.'),
    block: z.string(),
    blockCount: z.number().int(),
    width: z.number().int(),
    height: z.number().int(),
    scale: z.number().int().describe('Pixels per block. 1 means the plan was too big to enlarge.'),
    spanAcross: z.number().int().describe('Blocks across the picture, before scaling.'),
    spanUp: z.number().int().describe('Blocks up the picture, before scaling.'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: ({ planId, view, size }) => {
    const plan = requirePlan(planId);

    const chosen = view ?? 'front';
    const drawn = renderPlan(plan.positions, chosen, size ?? 256, size ?? 256);

    return {
      planId,
      view: chosen,
      shape: plan.shape,
      // The id alone. The picture is a silhouette with depth shading and does not draw block
      // colours, so the states have nothing to say here - they matter when the plan is placed.
      block: plan.block.id,
      blockCount: plan.positions.length,
      width: drawn.width,
      height: drawn.height,
      scale: drawn.scale,
      spanAcross: drawn.spanAcross,
      spanUp: drawn.spanUp,
      // Hung on a symbol so it does not land in the JSON the model reads. A base64 PNG there
      // would be tens of kilobytes of context spent on something it cannot read as text.
      [IMAGE_CONTENT]: { data: drawn.png.toString('base64'), mimeType: 'image/png' },
    };
  },
});

/**
 * Putting a plan into the world.
 *
 * The missing half of `dryRun`. A build tool with `dryRun` set worked the shape out, kept it,
 * and handed back a planId - and the only thing that could be done with that id was draw it.
 * Building the shape it described meant calling the build tool a second time, without the
 * flag, which computes the whole thing again and gives a *different* plan. "Look before you
 * build" therefore cost two computations and left two plans behind, which is not what the
 * flag was for.
 *
 * It is also what the set operations need. They take plans and produce plans, so without a
 * door from a plan to the world, a shape with a hole cut in it is a result with nowhere to go.
 *
 * The plan survives being placed. Placing is not consuming: the same shape goes down twice in
 * two places by way of plan.move, and a plan that vanished on use would make that two builds.
 */
export const planPlace = (runner: CommandRunner) =>
  defineTool({
    name: 'plan.place',
    title: 'Place a plan',
    description: [
      'Build a shape that has already been worked out. Pass the planId from any build.* result, or from one of the plan.* tools that combine shapes.',
      'This is how dryRun pays off: work a shape out without placing it, draw it with plan.preview, and place that same shape once it is right — rather than calling the build tool a second time, which computes it again.',
      'It is also the only way to place the result of plan.combine, plan.shell, plan.slice and plan.move, since those produce plans and never touch the world.',
      'Every block and its states come from the plan, so a staircase worked out with a facing comes down facing the same way. Naming a block here replaces the id and drops the plan’s states with it, because a facing that belonged to one block means nothing on another.',
      'The plan is still there afterwards and can be placed again somewhere else.',
      'Do NOT use this to build a shape from scratch — the build.* tools compute the shape and place it in one call, and this needs a plan to already exist.',
      'A negative status is not a refusal: "0 blocks filled" is negative and describes a command that ran.',
    ].join(' '),
    inputSchema: {
      planId: z
        .string()
        .describe(
          'The planId from a build.* result or a plan.* result. Plans age out, so place it in the same session that made it.'
        ),
      block: BlockId.optional().describe(
        'Build it out of something else. Leave this out to use the block the plan was made with, which also keeps the plan’s block states.'
      ),
      states: BlockStates.optional().describe(
        'Block states for the block named here. Only meaningful alongside block; without it the plan’s own states are used.'
      ),
      dryRun: DryRunFlag.optional(),
    },
    outputSchema: BuildOutcome.shape,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    handler: async ({ planId, block, states, dryRun }) => {
      const plan = requirePlan(planId);

      const groups = repaint(plan.groups, block, states);
      const { positions: _positions, ...summary } = summariseBuild(plan.positions, mainBlock(groups).id);

      if (dryRun === true) {
        return { ...summary, planId, ...NOTHING_SENT, placed: false };
      }

      const report = await placeGroups(runner, groups, 'plan.place');
      return {
        ...summary,
        // The same id, not a new one. Nothing about the shape changed by placing it, and
        // minting a second handle for the same positions would only fill the store.
        planId,
        ...reportSending(report),
        placed: true,
      };
    },
  });

// --- the algebra -------------------------------------------------------------------------------
//
// Four tools that take plans and return plans. None of them touches the world: an operation
// that placed its own result would make "sphere minus sphere" put the outer sphere down first
// and then try to take it away again, which is both slower and visible. Placing is one door and
// it is plan.place.
//
// The maths is in `src/plan/ops.ts`, which knows nothing about tools, ids or the game.

/** What all four answer with. Shared so the four cannot drift into four different shapes. */
const PlanResultShape = {
  planId: z
    .string()
    .describe('Handle for the shape this produced. Pass it to plan.preview to look at it, or to plan.place to build it.'),
  blockCount: z.number().int().describe('How many blocks the resulting shape occupies.'),
  bounds: z
    .object({ min: BlockCoordinate, max: BlockCoordinate })
    .describe('Bounding box of the resulting shape.'),
  block: z.string().describe('The block the result carries, inherited from the plan it came from. The commonest when there are several.'),
  shape: z.string().describe('How the result was made, for when a picture comes back and needs a caption.'),
};

/** Stores a computed result and describes it the way all four describe theirs. */
function keepResult(positions: readonly Position[], shape: string, materials: readonly PlanGroup[]) {
  const { positions: _positions, ...summary } = summariseBuild(positions, mainBlock(materials).id);
  return { ...summary, shape, planId: storePlan(positions, shape, materials) };
}

export const planCombine = defineTool({
  name: 'plan.combine',
  title: 'Add, subtract or overlap shapes',
  description: [
    'Combine shapes that have already been worked out: keep everything in either of them, cut one out of another, or keep only where they overlap.',
    'This is how a shape gets a hole in it. A dome with a doorway is a dome minus a box; a pipe is a cylinder minus a thinner cylinder; a ring with a measured gap is a torus minus a wedge. Without it the only way to describe such a shape is a character at a time through build.layers, which comes out lumpy on anything curved.',
    '"union" keeps every block in any of the shapes. "minus" keeps the blocks of the first that are in none of the others. "intersect" keeps only the blocks in all of them.',
    'It places nothing. The result is a plan — look at it with plan.preview, build it with plan.place.',
    'Blocks come from the first plan given: where it had a block that one is kept, and everywhere else its commonest. The result says so when the others were made of something else.',
    'Do NOT use this to clear blocks that are already in the world. It works on shapes the server computed, has never looked at the world, and cutting a hole in a plan does not remove anything already standing there.',
    'An operation that leaves nothing — subtracting a shape from itself, or intersecting shapes that do not touch — is an error rather than an empty result, because a plan with no blocks cannot be told apart from one that was never worked out.',
  ].join(' '),
  inputSchema: {
    op: z
      .enum(['union', 'minus', 'intersect'])
      .describe(
        '"union" keeps everything, "minus" cuts the rest out of the first, "intersect" keeps only the overlap.'
      ),
    planIds: z
      .array(z.string())
      .min(2)
      .max(16)
      .describe(
        'Two or more planIds, from build.* results or from earlier plan.* results. For "minus", the first is the shape being cut and the rest are cut out of it.'
      ),
  },
  outputSchema: {
    ...PlanResultShape,
    blocksDiffered: z
      .boolean()
      .describe(
        'True when a later plan was made of something other than the first plan’s commonest block. The first plan’s blocks were used; name another with plan.place if that is wrong.'
      ),
  },
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: ({ op, planIds }) => {
    const plans = planIds.map(requirePlan);
    const groups = plans.map((plan) => plan.positions);
    const block = plans[0]!.block;

    const positions =
      op === 'union'
        ? union(groups)
        : op === 'intersect'
          ? intersection(groups)
          : difference(groups[0]!, groups.slice(1));

    return {
      ...keepResult(positions, `plan.combine ${op}`, shareOut(plans[0]!.groups, positions)),
      blocksDiffered: plans.slice(1).some((plan) => plan.groups.some((group) => group.block.id !== block.id)),
    };
  },
});

export const planShell = defineTool({
  name: 'plan.shell',
  title: 'Take the surface or the fill of a shape',
  description: [
    'Split a solid shape into its surface and what is under it, and keep one of the two.',
    '"outside" is every block with at least one face exposed — the skin of the shape. "inside" is everything else.',
    'Use it to build a shape out of two materials: place the inside as one block and the outside as another, in two calls. Use it on a shape that was not computed hollow, or on the result of plan.combine, which has no hollow option of its own.',
    'This is not the same as the hollow flag on the build tools. Hollow is decided while the shape is being worked out and gives a shell of a fixed thickness; this looks at a finished set of blocks and asks which of them can be seen.',
    'Faces only, not corners: a block touching the outside world along a diagonal alone counts as inside, because a diagonal is not a face you can see through.',
    'It places nothing — build the result with plan.place.',
    'Do NOT use this on a shape that is already a shell. Its inside is empty, and asking for it is an error rather than an empty plan.',
  ].join(' '),
  inputSchema: {
    planId: z.string().describe('The planId from a build.* result or an earlier plan.* result.'),
    side: z
      .enum(['outside', 'inside'])
      .describe('"outside" is the surface, "inside" is everything the surface encloses.'),
  },
  outputSchema: PlanResultShape,
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: ({ planId, side }) => {
    const plan = requirePlan(planId);
    const kept = shell(plan.positions, side);
    return keepResult(kept, `plan.shell ${side}`, shareOut(plan.groups, kept));
  },
});

export const planSlice = defineTool({
  name: 'plan.slice',
  title: 'Take layers off a shape',
  description: [
    'Keep a range of layers of a shape and drop the rest.',
    'Layers are counted from 0 at the low end of the axis, within the shape itself — layer 0 of a dome built at y 200 is its bottom layer, not the bottom of the world. That is what lets a range be written without knowing where the shape was put.',
    'The usual reason is a half of something: the lower half of a sphere is a dome, the upper half is a bowl. It also takes a single storey out of a tower, or a cross-section to look at with plan.preview.',
    'It places nothing — build the result with plan.place.',
    'Do NOT use this to build a shape one layer at a time. build.layers takes a whole grid of characters and is the tool for anything a parameter cannot describe.',
    'A range with no layers in it is an error rather than an empty plan.',
  ].join(' '),
  inputSchema: {
    planId: z.string().describe('The planId from a build.* result or an earlier plan.* result.'),
    axis: AxisSchema.describe(
      'Which way the layers stack. "y" gives horizontal layers, which is almost always what a building wants.'
    ),
    // Bounded by how many layers a plan could possibly have rather than by the world's
    // height. 384 was the height, and it is the wrong number for x and z: a 500-block bridge
    // deck sliced along its length is an ordinary request, and a height-shaped limit refused
    // it before any of this code ran. A plan holds at most MAX_STORED_POSITIONS blocks, so it
    // cannot have more layers than that on any axis.
    from: z
      .number()
      .int()
      .min(0)
      .max(MAX_STORED_POSITIONS)
      .describe('First layer to keep, counted from 0 at the low end of the shape.'),
    to: z
      .number()
      .int()
      .min(0)
      .max(MAX_STORED_POSITIONS)
      .describe('Last layer to keep, counted the same way. Give the same number as from for a single layer.'),
  },
  outputSchema: PlanResultShape,
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: ({ planId, axis, from, to }) => {
    const plan = requirePlan(planId);
    const kept = slice(plan.positions, axis, from, to);
    return keepResult(kept, `plan.slice ${axis} ${from}-${to}`, shareOut(plan.groups, kept));
  },
});

export const planMove = defineTool({
  name: 'plan.move',
  title: 'Move a plan',
  description: [
    'Shift a shape that has already been worked out, giving a new plan somewhere else.',
    'Use it to place the same shape more than once — work a window frame out once, then move and place it along a wall — and to line up the pieces of a shape built from several plans before combining them.',
    'It moves the plan, not what is in the world. Nothing already built goes anywhere; to move real blocks use build.clone_region.',
    'Blocks pushed past the limits of any world, y -512 to 511, are dropped, and the result says how many. Most worlds are shorter than that: plan.place checks the real one.',
    'It places nothing — build the result with plan.place.',
    'Do NOT use this to turn a shape. Turning is build.rotate, which is a different operation and reports its own losses.',
  ].join(' '),
  inputSchema: {
    planId: z.string().describe('The planId from a build.* result or an earlier plan.* result.'),
    by: BlockOffset.describe('How far to move it on each axis. These are offsets, not a destination.'),
  },
  outputSchema: {
    ...PlanResultShape,
    outOfWorld: z
      .number()
      .int()
      .describe('How many blocks the move pushed outside the world and were dropped. 0 when the whole shape fitted.'),
  },
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: ({ planId, by }) => {
    const plan = requirePlan(planId);
    const moved = translate(plan.positions, by);
    return {
      ...keepResult(
        moved.positions,
        'plan.move',
        shareOut(plan.groups, moved.positions, ({ x, y, z }) => ({ x: x - by.x, y: y - by.y, z: z - by.z }))
      ),
      outOfWorld: moved.outOfWorld,
    };
  },
});

export function planTools(runner: CommandRunner, bridge: WorldBridge): AnyToolDefinition[] {
  return [
    planPreview,
    planPlace(runner),
    // Beside placing, because it is the question placing leaves open.
    planVerify(bridge),
    planCombine,
    planShell,
    planSlice,
    planMove,
  ] as unknown as AnyToolDefinition[];
}
