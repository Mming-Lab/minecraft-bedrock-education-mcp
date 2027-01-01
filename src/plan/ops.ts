/**
 * Set operations over the positions a plan holds.
 *
 * Every shape tool computes a volume and places it. That is enough to draw a sphere and not
 * enough to draw a sphere with a hole in it, and the gap showed: a shell, a window, a dome,
 * a ring with a measured gap - all of them are one shape minus another, and none of them had
 * a route. The only way to get them was to describe the result a character at a time through
 * `build.layers`, which is how you get a lumpy curve.
 *
 * So shapes become values that can be combined. The plan store already holds them (`dryRun`
 * returns a planId without placing), and `build.rotate` already takes a planId and does
 * something with it, so the currency exists. These are the operations on it.
 *
 * ## Why a degenerate result throws
 *
 * `difference` that removes everything returns no array; it raises. The same for an
 * intersection of shapes that do not touch, and for a slice outside the shape.
 *
 * Returning `[]` would read as "here is your shape, it happens to be empty", and nothing
 * downstream can tell that apart from a shape that was never computed. A model that gets an
 * empty plan back reasonably concludes the operation worked and places nothing, and the
 * mistake surfaces much later as "why is there a hole in my building". The same reasoning is
 * why `InvalidArgumentError` exists for a zero radius: the legacy code returned `[]` for
 * every degenerate input and callers could not tell.
 *
 * ## Why these are not methods on the store
 *
 * They take and return bare position lists, so they can be tested without a store, a game, or
 * a tool. The store knows about ids and eviction; this file knows about sets.
 */

import { isInWorld, type Position } from '../geometry/core.js';
import type { Axis } from '../geometry/shapes.js';

/** The key a position takes inside a set. Integers already, so the string is exact. */
export function keyOf(p: Position): string {
  return `${p.x},${p.y},${p.z}`;
}

function fromKey(key: string): Position {
  const [x, y, z] = key.split(',');
  return { x: Number(x), y: Number(y), z: Number(z) };
}

/**
 * Set order is insertion order, which would make a result depend on the order the arguments
 * happened to be in. Sorting makes two ways of writing the same operation produce the same
 * plan, which is what lets a caller compare one against another.
 */
function sorted(keys: Iterable<string>): Position[] {
  const out = [...keys].map(fromKey);
  out.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
  return out;
}

function setOf(positions: readonly Position[], what: string): Set<string> {
  if (positions.length === 0) {
    throw new Error(`${what} is empty; there is nothing to combine`);
  }
  const set = new Set<string>();
  for (const p of positions) set.add(keyOf(p));
  return set;
}

function requireGroups(groups: readonly (readonly Position[])[], operation: string): Set<string>[] {
  if (groups.length < 2) {
    throw new Error(
      `${operation} needs at least two shapes; one shape combined with nothing is itself`
    );
  }
  return groups.map((group, index) => setOf(group, `shape ${index + 1}`));
}

function requireSomething(keys: Set<string>, what: string): Position[] {
  if (keys.size === 0) throw new Error(what);
  return sorted(keys);
}

/** Every cell that appears in any of the shapes. */
export function union(groups: readonly (readonly Position[])[]): Position[] {
  const sets = requireGroups(groups, 'union');
  const out = new Set<string>();
  for (const set of sets) for (const key of set) out.add(key);
  // Cannot be empty: every group was checked non-empty. Sorted for the reason above.
  return sorted(out);
}

/** Every cell of the first shape that is in none of the others. */
export function difference(
  base: readonly Position[],
  subtract: readonly (readonly Position[])[]
): Position[] {
  const keep = setOf(base, 'the shape being cut');
  if (subtract.length === 0) {
    throw new Error('difference needs something to subtract; cutting nothing away is a copy');
  }
  for (const [index, group] of subtract.entries()) {
    for (const key of setOf(group, `shape ${index + 2}`)) keep.delete(key);
  }
  return requireSomething(
    keep,
    'the subtraction removed every cell, so there is no shape left to place'
  );
}

/** Every cell that appears in all of the shapes. */
export function intersection(groups: readonly (readonly Position[])[]): Position[] {
  const [first, ...rest] = requireGroups(groups, 'intersection');
  const keep = new Set(first);
  for (const set of rest) {
    for (const key of keep) if (!set.has(key)) keep.delete(key);
  }
  return requireSomething(
    keep,
    'the shapes do not overlap anywhere, so the intersection is empty'
  );
}

/** The six cells a block touches face to face. Diagonals do not count as adjacency here. */
const NEIGHBOURS: readonly Position[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
];

/**
 * The surface of a shape, or everything under it.
 *
 * A cell is on the surface when any of its six face neighbours is not in the shape. That is
 * face adjacency rather than the 26 surrounding cells on purpose: a diagonal-only touch is
 * not a face you can see, and counting it would thin the shell to something with holes in it
 * when viewed straight on.
 *
 * `outside` and `inside` partition the shape, so a caller can take the surface in one block
 * and the fill in another without computing the same thing twice.
 */
export function shell(positions: readonly Position[], side: 'outside' | 'inside'): Position[] {
  const all = setOf(positions, 'the shape');
  const keep = new Set<string>();

  for (const key of all) {
    const p = fromKey(key);
    const exposed = NEIGHBOURS.some((d) => !all.has(keyOf({ x: p.x + d.x, y: p.y + d.y, z: p.z + d.z })));
    if (exposed === (side === 'outside')) keep.add(key);
  }

  return requireSomething(
    keep,
    side === 'outside'
      ? 'the shape has no surface, which should be impossible for a non-empty shape'
      : 'every cell of the shape is on its surface, so there is nothing inside it'
  );
}

/**
 * A range of layers, counted from 0 at the low end of the axis.
 *
 * Counting from the shape rather than from the world is what makes this usable without
 * knowing where the shape is: "the bottom half of that dome" is `0` to `radius`, whatever
 * height the dome was built at. It matches how the MakeCode extension numbers its layers.
 */
export function slice(
  positions: readonly Position[],
  axis: Axis,
  from: number,
  to: number
): Position[] {
  const all = setOf(positions, 'the shape');
  if (!Number.isInteger(from) || !Number.isInteger(to)) {
    throw new Error('layer numbers are whole numbers counted from 0');
  }
  if (from > to) {
    throw new Error(`layers ${from} to ${to} run backwards; give the lower layer first`);
  }

  let lowest = Infinity;
  for (const key of all) lowest = Math.min(lowest, fromKey(key)[axis]);

  const keep = new Set<string>();
  for (const key of all) {
    const layer = fromKey(key)[axis] - lowest;
    if (layer >= from && layer <= to) keep.add(key);
  }

  return requireSomething(
    keep,
    `the shape has no layers between ${from} and ${to} along ${axis}`
  );
}

/**
 * The same shape somewhere else.
 *
 * Cells pushed outside the world are dropped and **counted**. Silently keeping them would
 * produce commands the game refuses one at a time; silently dropping them would move a shape
 * and quietly make it smaller. The count is what lets the caller be told.
 */
export function translate(
  positions: readonly Position[],
  by: Position
): { positions: Position[]; outOfWorld: number } {
  const all = setOf(positions, 'the shape');
  const keep = new Set<string>();
  let outOfWorld = 0;

  for (const key of all) {
    const p = fromKey(key);
    const moved = { x: p.x + by.x, y: p.y + by.y, z: p.z + by.z };
    if (isInWorld(moved)) keep.add(keyOf(moved));
    else outOfWorld++;
  }

  if (keep.size === 0) {
    throw new Error(
      `moving by (${by.x}, ${by.y}, ${by.z}) puts every cell outside the world`
    );
  }
  return { positions: sorted(keep), outOfWorld };
}
