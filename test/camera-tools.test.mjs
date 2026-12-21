// The filming tools.
//
//   node test/camera-tools.test.mjs
//
// The compiler is tested next door in camera-shots.test.mjs. What is tested here is the part
// that talks: how a compiled timeline reaches the add-on, and - the thing most worth pinning -
// what the tool is allowed to claim when it returns.
//
// It returns while the take is still running, because the add-on plays the timeline in the
// background and a ninety-second tool call would hit the client's sixty second timeout. So
// "accepted" is the only honest word. A result that said the shot was filmed would be a lie
// told to a model that has no other way to find out, and it would find out by asking for the
// footage.

import { toolsFor, offlineBridge, offlineRunner } from '../dist/tools/index.js';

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

async function assertRejects(fn, what) {
  let message = '';
  let threw = false;
  try {
    await fn();
  } catch (error) {
    threw = true;
    message = error.message;
  }
  if (!threw) throw new Error(`${what} did not throw`);
  return message;
}

/** An add-on that records what it was asked and answers the way the real one does. */
function fakeBridge(overrides = {}) {
  const asked = [];
  return {
    asked,
    async request(action, args = {}) {
      asked.push({ action, args });
      if (overrides[action]) return { header: overrides[action](args), parts: [] };
      if (action === 'camload') {
        return { header: { ok: true, take: args.take, have: args.part + 1, of: args.of }, parts: [] };
      }
      if (action === 'camshoot') {
        return {
          header: { ok: true, take: args.take, steps: 0, shots: args.shots, totalTicks: args.totalTicks, replaced: false },
          parts: [],
        };
      }
      if (action === 'camstatus') {
        return { header: { ok: true, playing: false, take: 't0', step: 2, steps: 2, tick: 140, totalTicks: 140, failures: [], dropped: 0 }, parts: [] };
      }
      if (action === 'camstop') return { header: { ok: true, stopped: true, tick: 40 }, parts: [] };
      throw new Error(`the fake add-on has no answer for ${action}`);
    },
  };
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

const tool = (name, bridge = fakeBridge(), runner = fakeRunner()) =>
  toolsFor(bridge, runner).find((t) => t.name === name);

const AT = { x: 10, y: 70, z: -20 };
const LOOK = { x: 0, y: 64, z: 0 };

/** Two shots of seven and six seconds: 260 ticks, the sequence used throughout. */
const TWO_SHOTS = {
  shots: [
    { kind: 'move', pos: AT, facing: LOOK, seconds: 7, ease: 'in_out_sine' },
    { kind: 'move', pos: LOOK, facing: AT, seconds: 6, ease: 'in_out_sine' },
  ],
  follow: false,
  filming: false,
  restore: false,
};

console.log('camera tools');

await test('camera.shoot loads the timeline into the add-on and then starts it', async () => {
  const bridge = fakeBridge();
  await tool('camera.shoot', bridge).handler(TWO_SHOTS);

  const actions = bridge.asked.map((a) => a.action);
  assert(actions.includes('camload'), actions.join(', '));
  assert(actions[actions.length - 1] === 'camshoot', actions.join(', '));
});

await test('camera.shoot sends the compiled commands, not the shots', async () => {
  const bridge = fakeBridge();
  await tool('camera.shoot', bridge).handler(TWO_SHOTS);

  const loaded = bridge.asked.filter((a) => a.action === 'camload').flatMap((a) => a.args.steps);
  const commands = loaded.flatMap((step) => step[1]);
  assert(commands.length === 2, JSON.stringify(commands));
  assert(commands[0].startsWith('camera @s set minecraft:free ease 7 in_out_sine'), commands[0]);
  assert(loaded[1][0] === 140, `second step at tick ${loaded[1][0]}`);
});

await test('camera.shoot waits for the add-on to accept it', async () => {
  const bridge = fakeBridge({
    camshoot: () => ({ ok: false, error: 'no timeline loaded for take t0' }),
  });
  const message = await assertRejects(
    () => tool('camera.shoot', bridge).handler(TWO_SHOTS),
    'an add-on that refused the take'
  );
  assert(/no timeline loaded/.test(message), message);
});

await test('camera.shoot says it started, never that it finished', async () => {
  const bridge = fakeBridge();
  const shoot = tool('camera.shoot', bridge);
  const result = await shoot.handler(TWO_SHOTS);

  assert(result.accepted === true, 'it did not say the add-on accepted the take');
  for (const claim of ['filmed', 'finished', 'placed', 'done', 'recorded']) {
    assert(!(claim in result), `the result claims "${claim}", which it cannot know`);
    assert(!(claim in shoot.outputSchema), `the output schema offers "${claim}", which it cannot know`);
  }
});

await test('camera.shoot reports the total length and the rounding', async () => {
  const bridge = fakeBridge();
  const result = await tool('camera.shoot', bridge).handler(TWO_SHOTS);

  assert(result.totalTicks === 260, `totalTicks ${result.totalTicks}`);
  assert(result.roundedSeconds === 13, `roundedSeconds ${result.roundedSeconds}`);
  assert(result.rounded === false, 'it claimed to have rounded a whole number of ticks');
});

await test('camera.shoot says when a duration did not land on a tick', async () => {
  const bridge = fakeBridge();
  const result = await tool('camera.shoot', bridge).handler({
    ...TWO_SHOTS,
    shots: [{ kind: 'move', pos: AT, seconds: 0.01 }],
  });

  assert(result.rounded === true, 'it did not report the rounding');
  assert(result.requestedSeconds === 0.01, `requested ${result.requestedSeconds}`);
  assert(result.roundedSeconds === 0.05, `rounded ${result.roundedSeconds}`);
});

await test('camera.shoot says so when it replaced a running take', async () => {
  const bridge = fakeBridge({
    camshoot: (args) => ({ ok: true, take: args.take, replaced: true, totalTicks: args.totalTicks }),
  });
  const result = await tool('camera.shoot', bridge).handler(TWO_SHOTS);
  assert(result.replaced === true, 'it did not report that an earlier take was stopped');
});

await test('a long timeline is split into parts that each say how many there are', async () => {
  const bridge = fakeBridge();
  // Sixty shots, each with its own command and a teleport: well past one scriptevent.
  const many = Array.from({ length: 60 }, (_, i) => ({
    kind: 'move',
    pos: { x: i * 7, y: 90, z: -i * 11 },
    facing: LOOK,
    seconds: 1,
  }));
  await tool('camera.shoot', bridge).handler({ shots: many, follow: true, filming: true, restore: true });

  const loads = bridge.asked.filter((a) => a.action === 'camload');
  assert(loads.length > 1, `it fitted ${loads.length} part(s); the split never happened`);
  assert(
    loads.every((a) => a.args.of === loads.length),
    `the parts disagree about how many there are: ${loads.map((a) => a.args.of).join(',')}`
  );
  assert(
    loads.map((a) => a.args.part).join(',') === loads.map((_, i) => i).join(','),
    'the parts are not numbered 0 upwards'
  );
  assert(
    loads.every((a) => JSON.stringify(a.args).length <= 1800),
    'a part is too long to survive the trip'
  );
});

await test('camera.shoot with no add-on says the add-on did not answer', async () => {
  const message = await assertRejects(
    () => tool('camera.shoot', offlineBridge, offlineRunner).handler(TWO_SHOTS),
    'filming with nothing connected'
  );
  assert(/connect|add-on/i.test(message), message);
});

await test('camera.status reports what the add-on kept while it was quiet', async () => {
  const bridge = fakeBridge({
    camstatus: () => ({
      ok: true,
      playing: true,
      take: 't3',
      step: 1,
      steps: 4,
      tick: 40,
      totalTicks: 260,
      failures: [{ tick: 0, command: 'camera @s set minecraft:free pos 1 2 3', error: 'nope' }],
      dropped: 2,
    }),
  });

  const result = await tool('camera.status', bridge).handler({});

  assert(result.playing === true, 'it did not report that a take is running');
  assert(result.failures.length === 1, JSON.stringify(result.failures));
  assert(result.failures[0].command.startsWith('camera @s'), JSON.stringify(result.failures[0]));
  assert(result.dropped === 2, `dropped ${result.dropped}`);
});

await test('camera.status says plainly when nothing has been filmed', async () => {
  const bridge = fakeBridge({ camstatus: () => ({ ok: true, playing: false, take: null }) });
  const result = await tool('camera.status', bridge).handler({});
  assert(result.playing === false, 'it claimed a take was running');
  assert(result.take === null, `take ${result.take}`);
});

await test('camera.stop stops the take and says where it got to', async () => {
  const bridge = fakeBridge();
  const result = await tool('camera.stop', bridge).handler({});

  assert(bridge.asked.some((a) => a.action === 'camstop'), 'it never asked the add-on to stop');
  assert(result.stopped === true, 'it did not report stopping anything');
  assert(result.tick === 40, `tick ${result.tick}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
