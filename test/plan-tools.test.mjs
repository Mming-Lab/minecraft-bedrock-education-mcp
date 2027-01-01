// The plan tools that are not plan.preview.
//
//   node test/plan-tools.test.mjs
//
// A plan could be drawn and could be turned, and that was all. It could not be *placed*:
// `dryRun` handed back a planId whose only use was a picture, so looking before building meant
// computing the shape twice - once to look at and once to build. That is the hole plan.place
// closes, and it is also what the set operations need, because they produce plans and a plan
// that cannot be placed is a result with nowhere to go.
//
// What is checked first is the thing the plan store exists for: the block and its *states*
// come from the plan. A staircase worked out with a facing and placed later has to come down
// facing the same way, and the only reason that works is that the plan kept the states rather
// than the bare id.

import { toolsFor, offlineBridge } from '../dist/tools/index.js';
import { storePlan, resetPlans, getPlan } from '../dist/plan/store.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ok   ${name}`);
    })
    .catch((error) => {
      failed++;
      console.log(`  FAIL ${name}`);
      console.log(`       ${(error.stack ?? error.message).split('\n').slice(0, 4).join('\n       ')}`);
    });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// Takes a thunk, not a promise: the plan algebra handlers are synchronous and throw while the
// argument is being evaluated, so a promise never gets made and the rejection never arrives.
async function assertRejects(fn, what) {
  let threw = false;
  let message = '';
  try {
    await fn();
  } catch (error) {
    threw = true;
    message = error.message;
  }
  if (!threw) throw new Error(`${what} did not throw`);
  return message;
}

function fakeRunner() {
  const sent = [];
  return {
    sent,
    async run(commandLine) {
      // Asked before every build, and not part of it.
      if (commandLine === 'querytarget @s') return { commandLine, statusCode: 0, statusMessage: '', data: {} };
      sent.push(commandLine);
      return { commandLine, statusCode: 0, statusMessage: '', data: {} };
    },
  };
}

const tool = (runner, name) => toolsFor(offlineBridge, runner).find((t) => t.name === name);

const p = (x, y, z) => ({ x, y, z });

console.log('plan tools');

// --- plan.place ------------------------------------------------------------------------------

await test('plan.place sends fills for the stored positions', async () => {
  resetPlans();
  const runner = fakeRunner();
  const planId = storePlan([p(0, 0, 0), p(1, 0, 0), p(2, 0, 0)], 'build.line', { id: 'stone' });

  const result = await tool(runner, 'plan.place').handler({ planId });

  assert(runner.sent.length > 0, 'nothing was sent');
  assert(runner.sent.every((line) => /^(fill|setblock) /.test(line)), runner.sent.join(' | '));
  assert(runner.sent.join(' ').includes('stone'), runner.sent.join(' | '));
  assert(result.blockCount === 3, `blockCount ${result.blockCount}`);
  assert(result.placed === true, 'placed should be true');
});

await test('plan.place uses the block the plan was made with', async () => {
  resetPlans();
  const runner = fakeRunner();
  const planId = storePlan([p(0, 0, 0)], 'build.cube', { id: 'oak_stairs' });

  const result = await tool(runner, 'plan.place').handler({ planId });

  assert(result.block === 'oak_stairs', `block ${result.block}`);
  assert(runner.sent.join(' ').includes('oak_stairs'), runner.sent.join(' | '));
});

await test('plan.place keeps the states the plan was made with', async () => {
  resetPlans();
  const runner = fakeRunner();
  const planId = storePlan([p(0, 0, 0)], 'build.cube', {
    id: 'oak_stairs',
    states: { weirdo_direction: 2 },
  });

  await tool(runner, 'plan.place').handler({ planId });

  assert(
    runner.sent.join(' ').includes('weirdo_direction'),
    `the states did not reach the command: ${runner.sent.join(' | ')}`
  );
});

await test('plan.place overrides the block when one is given', async () => {
  resetPlans();
  const runner = fakeRunner();
  const planId = storePlan([p(0, 0, 0)], 'build.cube', { id: 'stone' });

  const result = await tool(runner, 'plan.place').handler({ planId, block: 'glass' });

  assert(result.block === 'glass', `block ${result.block}`);
  assert(!runner.sent.join(' ').includes('stone'), runner.sent.join(' | '));
});

await test('plan.place keeps the plan afterwards, so it can be placed again', async () => {
  resetPlans();
  const runner = fakeRunner();
  const planId = storePlan([p(0, 0, 0)], 'build.cube', { id: 'stone' });

  const result = await tool(runner, 'plan.place').handler({ planId });

  assert(getPlan(planId) !== undefined, 'the plan was dropped');
  assert(result.planId === planId, `returned ${result.planId}, expected the same plan`);
});

await test('plan.place on an unknown planId explains it has to be built again', async () => {
  resetPlans();
  const runner = fakeRunner();
  const message = await assertRejects(
    () => tool(runner, 'plan.place').handler({ planId: 'nope' }),
    'placing a plan that does not exist'
  );
  assert(/build/i.test(message), `the message does not say what to do: ${message}`);
  assert(runner.sent.length === 0, 'it sent something anyway');
});

await test('plan.place with dryRun sends nothing', async () => {
  resetPlans();
  const runner = fakeRunner();
  const planId = storePlan([p(0, 0, 0)], 'build.cube', { id: 'stone' });

  const result = await tool(runner, 'plan.place').handler({ planId, dryRun: true });

  assert(runner.sent.length === 0, runner.sent.join(' | '));
  assert(result.placed === false, 'placed should be false');
  assert(result.commandCount === 0, `commandCount ${result.commandCount}`);
});

// --- the algebra -----------------------------------------------------------------------------
// These four produce plans and never touch the world, which is the property most worth pinning:
// a tool that quietly built its intermediate result would make "sphere minus sphere" place the
// outer sphere first and then try to remove it.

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

await test('plan.combine union returns a new planId holding both shapes', async () => {
  resetPlans();
  const runner = fakeRunner();
  const a = storePlan([p(0, 0, 0)], 'build.cube', { id: 'stone' });
  const b = storePlan([p(1, 0, 0)], 'build.cube', { id: 'stone' });

  const result = await tool(runner, 'plan.combine').handler({ op: 'union', planIds: [a, b] });

  assert(result.planId !== a && result.planId !== b, 'it reused an input planId');
  assert(result.blockCount === 2, `blockCount ${result.blockCount}`);
  assert(getPlan(result.planId).positions.length === 2, 'the new plan was not stored');
});

await test('plan.combine minus subtracts the rest from the first', async () => {
  resetPlans();
  const runner = fakeRunner();
  const wall = storePlan(box(0, 0, 0, 4, 4, 0), 'build.cube', { id: 'stone' });
  const window = storePlan(box(1, 1, 0, 3, 3, 0), 'build.cube', { id: 'air' });

  const result = await tool(runner, 'plan.combine').handler({
    op: 'minus',
    planIds: [wall, window],
  });

  assert(result.blockCount === 25 - 9, `blockCount ${result.blockCount}`);
});

await test('plan.combine intersect keeps only the overlap', async () => {
  resetPlans();
  const runner = fakeRunner();
  const a = storePlan(box(0, 0, 0, 2, 0, 0), 'build.cube', { id: 'stone' });
  const b = storePlan(box(2, 0, 0, 4, 0, 0), 'build.cube', { id: 'stone' });

  const result = await tool(runner, 'plan.combine').handler({ op: 'intersect', planIds: [a, b] });

  assert(result.blockCount === 1, `blockCount ${result.blockCount}`);
});

await test('plan.combine with one planId throws', async () => {
  resetPlans();
  const runner = fakeRunner();
  const a = storePlan([p(0, 0, 0)], 'build.cube', { id: 'stone' });
  await assertRejects(
    () => tool(runner, 'plan.combine').handler({ op: 'union', planIds: [a] }),
    'combining one shape with nothing'
  );
});

await test('plan.combine minus of a plan with itself throws rather than returning nothing', async () => {
  resetPlans();
  const runner = fakeRunner();
  const a = storePlan([p(0, 0, 0)], 'build.cube', { id: 'stone' });

  const message = await assertRejects(
    () => tool(runner, 'plan.combine').handler({ op: 'minus', planIds: [a, a] }),
    'subtracting a shape from itself'
  );
  assert(/no shape left|empty/i.test(message), `unhelpful message: ${message}`);
});

await test('plan.combine takes the block of the first plan and says so when they differ', async () => {
  resetPlans();
  const runner = fakeRunner();
  const a = storePlan([p(0, 0, 0)], 'build.cube', { id: 'stone' });
  const b = storePlan([p(1, 0, 0)], 'build.cube', { id: 'glass' });

  const mixed = await tool(runner, 'plan.combine').handler({ op: 'union', planIds: [a, b] });
  assert(mixed.block === 'stone', `block ${mixed.block}`);
  assert(mixed.blocksDiffered === true, 'it did not report that the blocks differed');

  const same = await tool(runner, 'plan.combine').handler({ op: 'union', planIds: [a, a] });
  assert(same.blocksDiffered === false, 'it reported a difference that was not there');
});

await test('plan.combine on an unknown planId explains it has to be built again', async () => {
  resetPlans();
  const runner = fakeRunner();
  const a = storePlan([p(0, 0, 0)], 'build.cube', { id: 'stone' });
  const message = await assertRejects(
    () => tool(runner, 'plan.combine').handler({ op: 'union', planIds: [a, 'nope'] }),
    'combining with a plan that does not exist'
  );
  assert(/build/i.test(message), `the message does not say what to do: ${message}`);
});

await test('plan.shell outside of a solid cube gives the faces', async () => {
  resetPlans();
  const runner = fakeRunner();
  const cube = storePlan(box(0, 0, 0, 2, 2, 2), 'build.cube', { id: 'stone' });

  const outside = await tool(runner, 'plan.shell').handler({ planId: cube, side: 'outside' });
  assert(outside.blockCount === 26, `outside ${outside.blockCount}`);

  const inside = await tool(runner, 'plan.shell').handler({ planId: cube, side: 'inside' });
  assert(inside.blockCount === 1, `inside ${inside.blockCount}`);
});

await test('plan.slice takes layers from the low end of the axis', async () => {
  resetPlans();
  const runner = fakeRunner();
  // A column sitting at y=60, so "layer 0" has to mean the bottom of the shape, not y=0.
  const column = storePlan(box(0, 60, 0, 0, 63, 0), 'build.cube', { id: 'stone' });

  const result = await tool(runner, 'plan.slice').handler({
    planId: column,
    axis: 'y',
    from: 0,
    to: 1,
  });

  assert(result.blockCount === 2, `blockCount ${result.blockCount}`);
  const ys = getPlan(result.planId).positions.map((q) => q.y).sort((m, n) => m - n);
  assert(ys.join(',') === '60,61', `kept y ${ys.join(',')}`);
});

await test('plan.slice can cut a shape longer than the world is tall', async () => {
  resetPlans();
  const runner = fakeRunner();
  // A 500-block bridge deck running east. Layers along x go well past 384, which is the
  // world's *height* and has nothing to do with how long a shape can be.
  const deck = storePlan(box(0, 64, 0, 499, 64, 0), 'build.cube', { id: 'stone' });

  // Through the schema as well as the handler: the SDK validates first, so a bound that is
  // too low rejects the call before any of this code runs.
  const slice = tool(runner, 'plan.slice');
  assert(slice.inputSchema.from.safeParse(400).success, 'layer 400 is not an allowed "from"');
  assert(slice.inputSchema.to.safeParse(499).success, 'layer 499 is not an allowed "to"');

  const result = await slice.handler({ planId: deck, axis: 'x', from: 400, to: 499 });
  assert(result.blockCount === 100, `blockCount ${result.blockCount}`);
});

await test('plan.move shifts the shape and reports cells that left the world', async () => {
  resetPlans();
  const runner = fakeRunner();
  const pair = storePlan([p(0, 0, 0), p(0, 100, 0)], 'build.cube', { id: 'stone' });

  const result = await tool(runner, 'plan.move').handler({
    planId: pair,
    by: { x: 0, y: 450, z: 0 },
  });

  assert(result.blockCount === 1, `blockCount ${result.blockCount}`);
  assert(result.outOfWorld === 1, `outOfWorld ${result.outOfWorld}`);
});

await test('plan.move goes down as far as it goes up', async () => {
  // The offset borrowed the schema of a coordinate, so 64 was the furthest anything could come
  // down while 320 was allowed up. Through the schema, because that is where it was refused.
  const { by } = tool(fakeRunner(), 'plan.move').inputSchema;
  for (const y of [-1023, -100, 100, 1023]) assert(by.safeParse({ x: 0, y, z: 0 }).success, `y ${y} was refused`);
  assert(!by.safeParse({ x: 0, y: -1024, z: 0 }).success, 'further than any world is tall');
});

await test('none of the four send a single command', async () => {
  resetPlans();
  const runner = fakeRunner();
  const a = storePlan(box(0, 0, 0, 2, 2, 2), 'build.cube', { id: 'stone' });
  const b = storePlan([p(0, 0, 0)], 'build.cube', { id: 'stone' });

  await tool(runner, 'plan.combine').handler({ op: 'minus', planIds: [a, b] });
  await tool(runner, 'plan.shell').handler({ planId: a, side: 'outside' });
  await tool(runner, 'plan.slice').handler({ planId: a, axis: 'y', from: 0, to: 0 });
  await tool(runner, 'plan.move').handler({ planId: a, by: { x: 1, y: 0, z: 0 } });

  assert(runner.sent.length === 0, `they sent ${runner.sent.join(' | ')}`);
});

await test('the result of an operation can be placed', async () => {
  resetPlans();
  const runner = fakeRunner();
  const cube = storePlan(box(0, 0, 0, 2, 2, 2), 'build.cube', { id: 'stone' });

  const outside = await tool(runner, 'plan.shell').handler({ planId: cube, side: 'outside' });
  const placed = await tool(runner, 'plan.place').handler({ planId: outside.planId });

  assert(placed.blockCount === 26, `placed ${placed.blockCount}`);
  assert(runner.sent.length > 0, 'nothing reached the game');
});

await test('plan.place names the four tools whose results it is the only way to place', async () => {
  const text = tool(fakeRunner(), 'plan.place').description;
  for (const name of ['plan.combine', 'plan.shell', 'plan.slice', 'plan.move']) {
    assert(text.includes(name), `plan.place's description does not name ${name}`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
