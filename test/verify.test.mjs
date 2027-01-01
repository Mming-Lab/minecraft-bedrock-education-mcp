// Whether what was planned is what is standing, and plans made of more than one block.
//
//   node test/verify.test.mjs
//
// "Built" used to mean "the commands were sent". plan.verify looks. What it must never do is
// call something right that it did not look at, or wrong for the same reason.

import assert from 'node:assert/strict';

import { toolsFor } from '../dist/tools/index.js';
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

const p = (x, y, z) => ({ x, y, z });

function setup() {
  const world = new FakeWorld();
  const tools = new Map(toolsFor(world, world).map((tool) => [tool.name, tool]));
  const call = async (name, args = {}) => {
    const result = await tools.get(name).handler(args);
    for (const key of Object.keys(tools.get(name).outputSchema)) assert.ok(key in result || key === 'hollow', `${name} left out ${key}`);
    return result;
  };
  return { world, call };
}

const cube = (from, to, block = 'stone') => ({ corner1: from, corner2: to, block });
const post = { type: 'cube', ...cube(p(0, 64, 0), p(0, 66, 0), 'oak_log') };
const floor = { type: 'cube', ...cube(p(0, 63, 0), p(3, 63, 3), 'stone') };

console.log('plans of several blocks');

await test('a batch placed again keeps every block', async () => {
  const { world, call } = setup();
  const { planId } = await call('build.batch', { shapes: [floor, post], dryRun: true });
  await call('plan.place', { planId });
  assert.equal(world.at(0, 63, 0), 'stone');
  assert.equal(world.at(0, 66, 0), 'oak_log');
});

await test('moving, slicing, peeling and turning keep them too', async () => {
  const { world, call } = setup();
  const { planId } = await call('build.batch', { shapes: [floor, post], dryRun: true });

  const moved = await call('plan.move', { planId, by: p(100, 0, 0) });
  await call('plan.place', { planId: moved.planId });
  assert.deepEqual([world.at(103, 63, 3), world.at(100, 65, 0)], ['stone', 'oak_log']);

  const sliced = await call('plan.slice', { planId: moved.planId, axis: 'y', from: 1, to: 3 });
  assert.equal(sliced.block, 'oak_log');

  const shell = await call('plan.shell', { planId, side: 'outside' });
  const turned = await call('build.rotate', { planId: shell.planId, origin: p(0, 63, 0), axis: 'y', degrees: 180 });
  assert.equal(turned.lost, 0);
  assert.deepEqual([world.at(-3, 63, -3), world.at(0, 65, 0)], ['stone', 'oak_log']);
});

await test('combining keeps the first plan\'s blocks where it had them', async () => {
  const { world, call } = setup();
  const first = await call('build.batch', { shapes: [floor, post], dryRun: true });
  const second = await call('build.cube', { ...cube(p(0, 66, 0), p(0, 67, 0), 'glass'), dryRun: true });
  const both = await call('plan.combine', { op: 'union', planIds: [first.planId, second.planId] });
  assert.equal(both.blocksDiffered, true);
  await call('plan.place', { planId: both.planId });
  assert.equal(world.at(0, 66, 0), 'oak_log');
  assert.equal(world.at(0, 67, 0), 'stone', 'the first plan is mostly stone');
});

await test('states without a block are refused when there is more than one it could mean', async () => {
  const { call } = setup();
  const { planId } = await call('build.batch', { shapes: [floor, post], dryRun: true });
  await assert.rejects(call('plan.place', { planId, states: { pillar_axis: 'x' } }), /block/);
  await assert.rejects(call('build.rotate', { planId, origin: p(0, 63, 0), axis: 'y', degrees: 90, states: { pillar_axis: 'x' } }), /block/);
});

console.log('\nplan.verify');

await test('a build that is there matches', async () => {
  const { call } = setup();
  const { planId } = await call('build.batch', { shapes: [floor, post] });
  const result = await call('plan.verify', { planId });
  assert.equal(result.matches, true);
  assert.equal(result.correct, 19);
  assert.equal(result.checkedBlocks, 19);
  assert.equal(result.totalBlocks, 19);
  assert.equal(result.dimension, 'overworld');
  assert.equal(result.advice, null);
});

await test('a grid of layers can be checked, air included', async () => {
  const { world, call } = setup();
  const { planId } = await call('build.layers', { origin: p(0, 64, 0), palette: { a: 'stone' }, layers: [{ rows: ['a.a'] }] });
  assert.equal((await call('plan.verify', { planId })).matches, true);
  world.set(1, 64, 0, 'dirt');
  const result = await call('plan.verify', { planId });
  assert.equal(result.matches, false);
  assert.deepEqual(result.differences, [{ expected: 'air', found: 'dirt', count: 1 }]);
});

await test('missing and different are told apart, with where', async () => {
  const { world, call } = setup();
  const { planId } = await call('build.cube', cube(p(0, 64, 0), p(9, 64, 0)));
  world.set(3, 64, 0, 'air');
  world.set(4, 64, 0, 'air');
  world.set(5, 64, 0, 'glass');
  const result = await call('plan.verify', { planId });
  assert.equal(result.matches, false);
  assert.deepEqual([result.correct, result.missing, result.different, result.unread], [7, 2, 1, 0]);
  assert.deepEqual(result.differences, [
    { expected: 'stone', found: 'air', count: 2 },
    { expected: 'stone', found: 'glass', count: 1 },
  ]);
  assert.deepEqual(result.examples[0], { position: p(3, 64, 0), expected: 'stone', found: 'air' });
});

await test('what could not be read is neither right nor wrong', async () => {
  const { world, call } = setup();
  const { planId } = await call('build.cube', cube(p(0, 64, 0), p(31, 64, 0)));
  world.loaded = (x) => x < 1;
  const result = await call('plan.verify', { planId });
  assert.equal(result.matches, null);
  assert.equal(result.unread, 16);
  assert.equal(result.checkedBlocks, 16);
  assert.match(result.advice, /not loaded/);
  world.set(0, 64, 0, 'air');
  assert.equal((await call('plan.verify', { planId })).matches, false, 'a known fault was hidden by an unread part');
});

await test('a large plan is sampled across its whole length, and says how much', async () => {
  const { world, call } = setup();
  const { planId } = await call('build.line', { start: p(0, 64, 0), end: p(3199, 64, 0), block: 'stone' });
  const seen = [];
  const { request } = world;
  world.request = (action, args) => (seen.push(args.x1), request(action, args));
  const result = await call('plan.verify', { planId });
  assert.equal(result.matches, null);
  assert.equal(result.totalBlocks, 3200);
  assert.equal(result.checkedBlocks, 64 * 16);
  assert.equal(world.reads, 64);
  assert.ok(Math.min(...seen) < 100 && Math.max(...seen) > 3000, 'only one end was looked at');
  assert.match(result.advice, /1024 of 3200/);
});

await test('only the places with blocks in them are read', async () => {
  const { world, call } = setup();
  const { planId } = await call('build.batch', {
    shapes: [{ type: 'cube', ...cube(p(0, 64, 0), p(0, 64, 0)) }, { type: 'cube', ...cube(p(300, 64, 0), p(300, 64, 0)) }],
  });
  await call('plan.verify', { planId });
  assert.equal(world.reads, 2);
});

await test('one dimension throughout, even if the player walks through a portal', async () => {
  const { world, call } = setup();
  const { planId } = await call('build.cube', cube(p(0, 64, 0), p(47, 64, 0)));
  const { request } = world;
  world.request = async (...args) => {
    const answer = await request(...args);
    world.dimension = 'nether';
    return answer;
  };
  const result = await call('plan.verify', { planId });
  assert.equal(result.dimension, 'overworld');
  assert.equal(result.matches, true);
});

await test('with no add-on it says why rather than that it is wrong', async () => {
  const { world, call } = setup();
  const { planId } = await call('build.cube', cube(p(0, 64, 0), p(0, 64, 0)));
  world.request = async () => {
    throw new Error('the add-on did not answer');
  };
  await assert.rejects(call('plan.verify', { planId }), /did not answer/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
