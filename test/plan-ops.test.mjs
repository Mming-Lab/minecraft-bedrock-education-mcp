// Set operations over the positions a plan holds.
//
//   node test/plan-ops.test.mjs
//
// These are the operations that let a shape be cut rather than only drawn: a shell is a
// sphere minus a smaller sphere, a window is a wall minus a box, a dome is a sphere with its
// lower layers taken off. None of it touches the game, so all of it is tested here.
//
// The rule every one of them follows is the one the rest of this project follows: a degenerate
// result is an exception, never an empty array. "I subtracted and nothing was left" is not a
// successful build of nothing - it is a question the caller got wrong, and returning [] makes
// it indistinguishable from a shape that was never computed.

import {
  union,
  difference,
  intersection,
  shell,
  slice,
  translate,
} from '../dist/plan/ops.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertThrows(fn, what) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(`${what} did not throw`);
}

const p = (x, y, z) => ({ x, y, z });
const key = (q) => `${q.x},${q.y},${q.z}`;
const keys = (list) => list.map(key);

/** Every block of the box between two corners, inclusive. */
function box(x0, y0, z0, x1, y1, z1) {
  const out = [];
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      for (let z = z0; z <= z1; z++) out.push(p(x, y, z));
    }
  }
  return out;
}

console.log('plan ops');

// --- union / difference / intersection -------------------------------------------------------

test('union merges and dedupes', () => {
  const result = union([
    [p(0, 0, 0), p(1, 0, 0)],
    [p(1, 0, 0), p(2, 0, 0)],
  ]);
  assert(result.length === 3, `expected 3 cells, got ${result.length}`);
  assert(keys(result).join(' ') === '0,0,0 1,0,0 2,0,0', keys(result).join(' '));
});

test('difference removes the overlap', () => {
  const result = difference(
    [p(0, 0, 0), p(1, 0, 0), p(2, 0, 0)],
    [[p(1, 0, 0)]]
  );
  assert(keys(result).join(' ') === '0,0,0 2,0,0', keys(result).join(' '));
});

test('difference subtracts every group, not only the first', () => {
  const result = difference(
    [p(0, 0, 0), p(1, 0, 0), p(2, 0, 0)],
    [[p(0, 0, 0)], [p(2, 0, 0)]]
  );
  assert(keys(result).join(' ') === '1,0,0', keys(result).join(' '));
});

test('intersection keeps only shared cells', () => {
  const result = intersection([
    [p(0, 0, 0), p(1, 0, 0)],
    [p(1, 0, 0), p(2, 0, 0)],
  ]);
  assert(keys(result).join(' ') === '1,0,0', keys(result).join(' '));
});

test('union of fewer than two groups throws', () => {
  assertThrows(() => union([[p(0, 0, 0)]]), 'union of one group');
  assertThrows(() => union([]), 'union of nothing');
});

test('intersection of fewer than two groups throws', () => {
  assertThrows(() => intersection([[p(0, 0, 0)]]), 'intersection of one group');
});

test('difference with nothing to subtract throws', () => {
  assertThrows(() => difference([p(0, 0, 0)], []), 'difference with no subtrahend');
});

test('difference that empties the base throws', () => {
  assertThrows(
    () => difference([p(0, 0, 0)], [[p(0, 0, 0)]]),
    'subtracting a shape from itself'
  );
});

test('intersection with no overlap throws', () => {
  assertThrows(
    () => intersection([[p(0, 0, 0)], [p(5, 0, 0)]]),
    'intersection of disjoint shapes'
  );
});

test('an empty group is refused rather than treated as nothing', () => {
  assertThrows(() => union([[p(0, 0, 0)], []]), 'union with an empty group');
});

// --- shell -----------------------------------------------------------------------------------

test('shell of a solid 3x3x3 cube: outside is 26, inside is 1', () => {
  const cube = box(0, 0, 0, 2, 2, 2);
  assert(cube.length === 27, `the fixture is ${cube.length}, not 27`);

  const outside = shell(cube, 'outside');
  const inside = shell(cube, 'inside');
  assert(outside.length === 26, `outside is ${outside.length}, not 26`);
  assert(inside.length === 1, `inside is ${inside.length}, not 1`);
  assert(key(inside[0]) === '1,1,1', `inside is ${key(inside[0])}, not the centre`);
});

test('shell outside keeps a cell when any of its six neighbours is outside the set', () => {
  // A single block has all six neighbours outside, so the whole of it is surface.
  const one = [p(0, 0, 0)];
  assert(shell(one, 'outside').length === 1, 'a lone block should be all surface');
});

test('shell inside of a shape with no interior throws', () => {
  assertThrows(() => shell([p(0, 0, 0)], 'inside'), 'inside of a single block');
});

test('shell outside and inside partition the shape', () => {
  const cube = box(0, 0, 0, 3, 3, 3);
  const total = shell(cube, 'outside').length + shell(cube, 'inside').length;
  assert(total === cube.length, `${total} parts for ${cube.length} cells`);
});

// --- slice -----------------------------------------------------------------------------------

test('slice counts layers from 0 at the low end of the axis', () => {
  const column = [p(0, 10, 0), p(0, 11, 0), p(0, 12, 0), p(0, 13, 0)];
  const result = slice(column, 'y', 0, 1);
  assert(keys(result).join(' ') === '0,10,0 0,11,0', keys(result).join(' '));
});

test('slice works on x and z as well as y', () => {
  const row = [p(5, 0, 0), p(6, 0, 0), p(7, 0, 0)];
  assert(keys(slice(row, 'x', 2, 2)).join(' ') === '7,0,0', 'x');
});

test('slice with from after to throws', () => {
  assertThrows(() => slice([p(0, 0, 0), p(0, 1, 0)], 'y', 1, 0), 'reversed range');
});

test('slice with a range outside the plan throws', () => {
  assertThrows(() => slice([p(0, 0, 0), p(0, 1, 0)], 'y', 5, 6), 'a range past the top');
});

// --- translate -------------------------------------------------------------------------------

test('translate moves every cell', () => {
  const { positions, outOfWorld } = translate([p(0, 0, 0), p(1, 0, 0)], p(10, 2, -3));
  assert(keys(positions).join(' ') === '10,2,-3 11,2,-3', keys(positions).join(' '));
  assert(outOfWorld === 0, `outOfWorld is ${outOfWorld}`);
});

test('translate reports how many cells left the world', () => {
  // No world goes past 511, so this pushes one of the two out and keeps the other.
  const { positions, outOfWorld } = translate([p(0, 0, 0), p(0, 100, 0)], p(0, 450, 0));
  assert(positions.length === 1, `kept ${positions.length}, expected 1`);
  assert(outOfWorld === 1, `outOfWorld is ${outOfWorld}, expected 1`);
});

test('translate that empties the shape throws', () => {
  assertThrows(() => translate([p(0, 0, 0)], p(0, 10_000, 0)), 'moving everything out of the world');
});

// --- shared guarantees -------------------------------------------------------------------------

test('results are sorted by x, then y, then z', () => {
  const scrambled = [p(1, 0, 0), p(0, 5, 0), p(0, 0, 9), p(0, 0, 0)];
  const result = union([scrambled, [p(0, 0, 0)]]);
  assert(keys(result).join(' ') === '0,0,0 0,0,9 0,5,0 1,0,0', keys(result).join(' '));
});

test('duplicates inside one group are removed', () => {
  const result = union([[p(0, 0, 0), p(0, 0, 0)], [p(1, 0, 0)]]);
  assert(result.length === 2, `expected 2, got ${result.length}`);
});

test('the inputs are not modified', () => {
  const a = [p(1, 0, 0), p(0, 0, 0)];
  const before = keys(a).join(' ');
  union([a, [p(2, 0, 0)]]);
  assert(keys(a).join(' ') === before, 'union reordered its argument');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
