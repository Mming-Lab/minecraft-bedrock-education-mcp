/**
 * Which block goes where, in a plan made of more than one.
 *
 * The operations in `ops.ts` work on positions alone, and a plan used to carry a single block,
 * so a batch kept as a plan and placed again came back in one material. Here the blocks are
 * given back to whatever positions came out.
 */

import { formatBlock, type BlockSpec } from '../commands/index.js';
import type { Position } from '../geometry/index.js';
import { keyOf } from './ops.js';

/** One block and every position it goes in. No position is in two groups of the same plan. */
export interface PlanGroup {
  readonly block: BlockSpec;
  readonly positions: readonly Position[];
}

/** The block most of it is made of, which is what a caption needs. */
export function mainBlock(groups: readonly PlanGroup[]): BlockSpec {
  return groups.reduce((most, group) => (group.positions.length > most.positions.length ? group : most)).block;
}

/**
 * Shares positions out among the blocks they had in `from`, and the main one where they had none.
 *
 * `was` says where a position came from, for a shape that has been moved.
 */
export function shareOut(
  from: readonly PlanGroup[],
  positions: readonly Position[],
  was: (position: Position) => Position = (position) => position
): PlanGroup[] {
  if (from.length === 1) return [{ block: from[0]!.block, positions }];

  const owner = new Map<string, number>();
  from.forEach((group, index) => {
    for (const position of group.positions) owner.set(keyOf(position), index);
  });
  const main = from.findIndex((group) => group.block === mainBlock(from));
  const shared: Position[][] = from.map(() => []);
  for (const position of positions) shared[owner.get(keyOf(was(position))) ?? main]!.push(position);
  return from.map(({ block }, index) => ({ block, positions: shared[index]! })).filter((group) => group.positions.length > 0);
}

/**
 * Runs something that moves positions over each block in turn.
 *
 * Two that land in one place can only leave one behind, and the earlier block keeps it.
 */
export function mapGroups(
  groups: readonly PlanGroup[],
  move: (positions: readonly Position[]) => readonly Position[]
): PlanGroup[] {
  const taken = new Set<string>();
  return groups
    .map(({ block, positions }) => ({
      block,
      positions: move(positions).filter((position) => {
        const key = keyOf(position);
        return !taken.has(key) && taken.add(key);
      }),
    }))
    .filter((group) => group.positions.length > 0);
}

/**
 * The plan's blocks, unless the caller named something else to build it out of.
 *
 * Naming a block drops the plan's states with it, because a facing that belonged to one block
 * means nothing on another.
 */
export function repaint(
  groups: readonly PlanGroup[],
  block: string | undefined,
  states: BlockSpec['states'] | undefined
): PlanGroup[] {
  if (block === undefined && states === undefined) return [...groups];
  if (block === undefined && groups.length > 1) {
    throw new Error(
      `this plan is made of ${groups.length} blocks (${groups.map((group) => formatBlock(group.block)).join(', ')}), so it is not clear which the states are for. ` +
        'Name the block as well to build all of it from that one, or leave the states out to keep every block as planned.'
    );
  }
  const chosen: BlockSpec = { id: block ?? groups[0]!.block.id, ...(states === undefined ? {} : { states }) };
  return [{ block: chosen, positions: groups.length === 1 ? groups[0]!.positions : groups.flatMap((group) => group.positions) }];
}
