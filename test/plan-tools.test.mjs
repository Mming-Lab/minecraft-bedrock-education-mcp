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

async function assertRejects(promise, what) {
  let threw = false;
  let message = '';
  try {
    await promise;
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
    tool(runner, 'plan.place').handler({ planId: 'nope' }),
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
