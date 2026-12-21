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

import { getPlan, type StoredPlan } from '../plan/store.js';
import type { BlockSpec } from '../commands/index.js';
import { placeGroups } from '../execute/placer.js';
import { renderPlan } from '../render/png.js';
import type { CommandRunner } from '../bridge/index.js';
import {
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
      'It is also the only way to place the result of the plan tools that combine and cut shapes, since those produce plans and never touch the world.',
      'The block and its states come from the plan, so a staircase worked out with a facing comes down facing the same way. Naming a block here replaces the id and drops the plan’s states with it, because a facing that belonged to one block means nothing on another.',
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

      // Same rule as build.rotate: naming a block replaces the id, and the plan's states go
      // with it unless new ones are given. Keeping them would put a staircase's facing onto
      // whatever the caller renamed it to, which is a different block with different states.
      const chosen: BlockSpec =
        block === undefined
          ? states === undefined
            ? plan.block
            : { id: plan.block.id, states }
          : states === undefined
            ? { id: block }
            : { id: block, states };

      const { positions: _positions, ...summary } = summariseBuild(plan.positions, chosen.id);

      if (dryRun === true) {
        return { ...summary, planId, commandCount: 0, unsent: [], negative: [], placed: false };
      }

      const report = await placeGroups(runner, [{ block: chosen, positions: plan.positions }]);
      return {
        ...summary,
        // The same id, not a new one. Nothing about the shape changed by placing it, and
        // minting a second handle for the same positions would only fill the store.
        planId,
        commandCount: report.commandCount,
        unsent: report.unsent,
        negative: report.negative,
        placed: true,
      };
    },
  });

export function planTools(runner: CommandRunner): AnyToolDefinition[] {
  return [planPreview, planPlace(runner)] as unknown as AnyToolDefinition[];
}
