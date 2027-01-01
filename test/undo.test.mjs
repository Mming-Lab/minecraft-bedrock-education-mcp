// Putting a build back, and knowing which dimension it went into.
//
//   node test/undo.test.mjs
//
// What matters is what is standing afterwards, so these run against a world that holds blocks.
// The failures worth the most care are the quiet ones: an undo that restores half of a build
// and says it is done, or that skips a build it never remembered and takes the one before it.

import assert from 'node:assert/strict';

import { toolsFor, offlineBridge } from '../dist/tools/index.js';
import { FakeWorld } from './fake-world.mjs';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${(error.stack ?? error.message).split('\n').slice(0, 4).join('\n       ')}`);
  }
}

const HEIGHTS = { overworld: [-64, 319], nether: [0, 127], the_end: [0, 255] };

function setup({ heights } = {}) {
  const world = new FakeWorld();
  const bridge = heights
    ? { asked: 0, request: async () => (bridge.asked++, { header: { ok: true, heights }, parts: [] }) }
    : offlineBridge;
  const tools = new Map(toolsFor(bridge, world).map((tool) => [tool.name, tool]));
  return { world, bridge, call: (name, args = {}) => tools.get(name).handler(args) };
}

const cube = (from, to, block = 'stone') => ({ corner1: from, corner2: to, block });
const p = (x, y, z) => ({ x, y, z });
const saves = (world) => world.sent.filter((line) => line.startsWith('structure save') && !line.includes('~'));

console.log('which dimension');

await test('a build says which dimension it went into', async () => {
  const { world, call } = setup();
  assert.equal((await call('build.cube', cube(p(0, 64, 0), p(1, 64, 1)))).dimension, 'overworld');
  world.dimension = 'nether';
  assert.equal((await call('build.cube', cube(p(0, 64, 0), p(1, 64, 1)))).dimension, 'nether');
});

await test('the heights are those of the dimension being built in', async () => {
  const { world, bridge, call } = setup({ heights: HEIGHTS });
  await call('build.cube', cube(p(0, 120, 0), p(0, 130, 0)));
  assert.equal(bridge.asked, 0, 'an ordinary overworld build asked');
  world.dimension = 'nether';
  await call('build.cube', cube(p(0, 100, 0), p(0, 127, 0)));
  assert.equal(bridge.asked, 0, 'an ordinary nether build asked');
  await assert.rejects(call('build.cube', cube(p(0, 120, 0), p(0, 130, 0))), /y=0 to y=127.*3 blocks/);
  world.dimension = 'the_end';
  await call('build.cube', cube(p(0, 120, 0), p(0, 255, 0)));
});

console.log('\nbuild.undo');

await test('what stood there before comes back, air and all', async () => {
  const { world, call } = setup();
  world.set(0, 64, 0, 'chest');
  const built = await call('build.cube', cube(p(-2, 62, -2), p(2, 66, 2)));
  assert.deepEqual(built.undo, { available: true, reason: null });
  assert.equal(world.at(0, 64, 0), 'stone');

  const result = await call('build.undo');
  assert.equal(world.at(0, 64, 0), 'chest');
  assert.equal(world.blocks.size, 1);
  assert.equal(result.complete, true);
  assert.equal(result.tool, 'build.cube');
  assert.equal(result.blockCount, 125);
  assert.deepEqual(result.bounds, { min: p(-2, 62, -2), max: p(2, 66, 2) });
  assert.equal(result.dimension, 'overworld');
  assert.equal(result.remaining, 0);
  assert.equal(world.structures.size <= 1, true, 'the used structures were left in the game');
});

await test('builds on top of each other come off in reverse', async () => {
  const { world, call } = setup();
  await call('build.cube', cube(p(0, 64, 0), p(3, 64, 0), 'stone'));
  await call('build.cube', cube(p(2, 64, 0), p(5, 64, 0), 'glass'));
  assert.equal((await call('build.undo')).remaining, 1);
  assert.equal(world.at(2, 64, 0), 'stone');
  assert.equal(world.at(5, 64, 0), 'air');
  await call('build.undo');
  assert.equal(world.blocks.size, 0);
  await assert.rejects(call('build.undo'), /nothing to undo/);
});

await test('only the chunks that were built in are put back', async () => {
  const { world, call } = setup();
  await call('build.batch', {
    shapes: [{ type: 'cube', ...cube(p(0, 64, 0), p(0, 64, 0)) }, { type: 'cube', ...cube(p(40, 64, 0), p(40, 64, 0)) }],
  });
  world.set(20, 64, 0, 'bookshelf');
  await call('build.undo');
  assert.equal(world.at(20, 64, 0), 'bookshelf');
  assert.equal(world.blocks.size, 1);
});

await test('a build in another dimension is not undone from here', async () => {
  const { world, call } = setup();
  await call('build.cube', cube(p(0, 64, 0), p(0, 64, 0)));
  world.dimension = 'nether';
  await assert.rejects(call('build.undo'), /overworld.*nether/);
  assert.equal(world.at(0, 64, 0, 'overworld'), 'stone');
  world.dimension = 'overworld';
  await call('build.undo');
  assert.equal(world.blocks.size, 0);
});

await test('a build that was only partly remembered says so, when built and when undone', async () => {
  const { world, call } = setup();
  world.loaded = (x) => x < 2;
  const built = await call('build.cube', cube(p(0, 64, 0), p(47, 64, 0)));
  assert.equal(built.undo.available, false);
  assert.match(built.undo.reason, /1 of 3/);
  const result = await call('build.undo');
  assert.equal(result.complete, false);
  assert.match(result.advice, /1 of 3/);
  assert.equal(world.blocks.size, 0);
  assert.equal(result.remaining, 0);
});

await test('what could not be put back can be tried again', async () => {
  const { world, call } = setup();
  await call('build.cube', cube(p(0, 64, 0), p(47, 64, 0)));
  world.loaded = (x) => x < 2;
  const first = await call('build.undo');
  assert.equal(first.complete, false);
  assert.equal(first.piecesFailed, 1);
  assert.equal(first.remaining, 1);
  world.loaded = () => true;
  const second = await call('build.undo');
  assert.equal(second.complete, true);
  assert.equal(world.blocks.size, 0);
});

await test('out of reach altogether is not mistaken for a world that was reopened', async () => {
  const { world, call } = setup();
  await call('build.cube', cube(p(0, 64, 0), p(0, 64, 0)));
  world.loaded = () => false;
  await assert.rejects(call('build.undo'), /not loaded/);
  world.loaded = () => true;
  assert.equal((await call('build.undo')).complete, true);
});

await test('a reopened world has nothing to undo, and the old builds are forgotten', async () => {
  const { world, call } = setup();
  await call('build.cube', cube(p(0, 64, 0), p(0, 64, 0)));
  world.reopen();
  await assert.rejects(call('build.undo'), /closed/);
  await assert.rejects(call('build.undo'), /nothing to undo/);

  await call('build.cube', cube(p(0, 64, 0), p(0, 64, 0)));
  world.reopen();
  await call('build.cube', cube(p(9, 64, 0), p(9, 64, 0)));
  assert.equal((await call('build.undo')).remaining, 0);
});

await test('a build too wide to remember is not skipped over in silence', async () => {
  const { world, call } = setup();
  await call('build.cube', cube(p(0, 70, 0), p(0, 70, 0), 'glass'));
  const wide = await call('build.line', { start: p(0, 64, 0), end: p(5000, 64, 0), block: 'stone' });
  assert.equal(wide.undo.available, false);
  assert.equal(saves(world).length, 1);
  await assert.rejects(call('build.undo'), /build\.line.*again/);
  assert.equal(world.at(0, 70, 0), 'glass');
  await call('build.undo');
  assert.equal(world.at(0, 70, 0), 'air');
});

await test('a moved region goes back where it came from', async () => {
  const { world, call } = setup();
  world.set(0, 64, 0, 'stone');
  world.set(100, 64, 0, 'dirt');
  const moved = await call('build.clone_region', { corner1: p(0, 64, 0), corner2: p(1, 65, 1), destination: p(100, 64, 0), clone_mode: 'move' });
  assert.equal(moved.undo.available, true);
  assert.equal(moved.dimension, 'overworld');
  assert.equal(world.at(0, 64, 0), 'air');
  const undone = await call('build.undo');
  assert.equal(undone.tool, 'build.clone_region');
  assert.equal(world.at(0, 64, 0), 'stone');
  assert.equal(world.at(100, 64, 0), 'dirt');
});

await test('twenty builds are kept and the oldest is let go of', async () => {
  const { world, call } = setup();
  for (let i = 0; i < 21; i++) await call('build.cube', cube(p(i, 64, 0), p(i, 64, 0)));
  for (let i = 0; i < 20; i++) await call('build.undo');
  await assert.rejects(call('build.undo'), /nothing to undo/);
  assert.equal(world.at(0, 64, 0), 'stone');
  assert.equal(world.structures.size <= 1, true);
});

await test('a dry run is not something to undo', async () => {
  const { world, call } = setup();
  const result = await call('build.cube', { ...cube(p(0, 64, 0), p(0, 64, 0)), dryRun: true });
  assert.equal(result.undo.available, false);
  assert.equal(result.dimension, null);
  assert.equal(world.sent.length, 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
