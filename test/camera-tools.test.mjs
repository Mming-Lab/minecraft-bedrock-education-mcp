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
  const concurrency = { inFlight: 0, peak: 0 };
  return {
    asked,
    concurrency,
    async request(action, args = {}) {
      asked.push({ action, args });
      concurrency.inFlight++;
      concurrency.peak = Math.max(concurrency.peak, concurrency.inFlight);
      // Yields, so a caller that awaits each request in turn is distinguishable from one that
      // starts them together.
      await new Promise((resolve) => setTimeout(resolve, 0));
      concurrency.inFlight--;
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

  // Entries, in order, across however many parts it took: [tick, command].
  const loaded = bridge.asked.filter((a) => a.action === 'camload').flatMap((a) => a.args.entries);
  const commands = loaded.map((entry) => entry[1]);
  assert(commands.length === 2, JSON.stringify(commands));
  assert(commands[0].startsWith('camera @s set minecraft:free ease 7 in_out_sine'), commands[0]);
  assert(loaded[1][0] === 140, `second entry at tick ${loaded[1][0]}`);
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

await test('the parts of a long timeline are loaded together, not one after another', async () => {
  const bridge = fakeBridge();
  const many = Array.from({ length: 60 }, (_, i) => ({
    kind: 'move',
    pos: { x: i * 7, y: 90, z: -i * 11 },
    facing: LOOK,
    seconds: 1,
  }));
  await tool('camera.shoot', bridge).handler({ shots: many, follow: true, filming: true, restore: true });

  const loads = bridge.asked.filter((a) => a.action === 'camload').length;
  assert(loads > 1, `only ${loads} part(s); the test proves nothing`);
  // Every round trip through the bridge waits out a 1.5 second quiet window before it
  // resolves. Paying that once per part makes the time to *start* a take grow with its
  // length, and at the top of the allowed range it passes the client's own request timeout -
  // which is the failure this whole design exists to avoid.
  assert(
    bridge.concurrency.peak === loads,
    `${loads} parts but only ${bridge.concurrency.peak} in flight at once; they were sent one at a time`
  );
});

await test('no part ever exceeds what a scriptevent was measured to carry', async () => {
  const bridge = fakeBridge();
  // filming and restore are what make this hard: restore alone is sixteen commands in a
  // single tick, about 670 characters, so a part that can only be cut between steps cannot
  // hold it. Going over the ceiling does not drop the request - it stops the connection
  // answering anything at all - so this is the assertion that matters most in this file.
  await tool('camera.shoot', bridge).handler({
    shots: [{ kind: 'move', pos: AT, facing: LOOK, seconds: 2 }],
    follow: true,
    filming: true,
    restore: true,
  });

  const loads = bridge.asked.filter((a) => a.action === 'camload');
  assert(loads.length > 0, 'nothing was loaded');
  for (const load of loads) {
    // What actually goes on the wire: `scriptevent mcp:camload <id> ` plus the JSON.
    const line = `scriptevent mcp:camload abcd ${JSON.stringify(load.args)}`;
    assert(
      line.length <= 281,
      `a part came to ${line.length} characters; 281 is the longest measured to arrive`
    );
  }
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

// --- the two that do not need the add-on ---------------------------------------------------
// Neither waits for anything, so neither needs a clock inside the game. They go straight down
// the socket, which also means they still work in a world that has no add-on loaded - useful,
// because finding the camera position for a shot is the part a person does by eye.

await test('camera.set sends one shot straight away, without the add-on', async () => {
  const bridge = fakeBridge();
  const runner = fakeRunner();

  await tool('camera.set', bridge, runner).handler({
    shot: { kind: 'move', pos: AT, facing: LOOK, seconds: 0 },
  });

  assert(runner.sent.length === 1, runner.sent.join(' | '));
  assert(runner.sent[0] === 'camera @s set minecraft:free pos 10 70 -20 facing 0 64 0', runner.sent[0]);
  assert(bridge.asked.length === 0, 'it went through the add-on');
});

await test('camera.set refuses a hold, which only means something inside a take', () => {
  // Through the schema rather than the handler: the SDK validates before a handler is reached,
  // so that is the layer doing the refusing, and calling the handler directly would walk past
  // the thing under test.
  const shot = { kind: 'hold', seconds: 2 };
  assert(
    tool('camera.set').inputSchema.shot.safeParse(shot).success === false,
    'camera.set accepted a hold'
  );
  assert(
    tool('camera.shoot').inputSchema.shots.safeParse([shot]).success === true,
    'camera.shoot rejected a hold, which it needs'
  );
});

await test('camera.set returns without waiting out the ease', async () => {
  const runner = fakeRunner();
  const result = await tool('camera.set', fakeBridge(), runner).handler({
    shot: { kind: 'move', pos: AT, seconds: 5 },
  });

  // The command carries the five seconds; the tool does not spend them.
  assert(runner.sent[0].includes('ease 5 '), runner.sent[0]);
  assert(result.seconds === 5, `seconds ${result.seconds}`);
});

await test('camera.set can also fade, zoom, shake and follow something', async () => {
  const runner = fakeRunner();
  const set = tool('camera.set', fakeBridge(), runner);

  await set.handler({ shot: { kind: 'fov', degrees: 40, seconds: 1 } });
  await set.handler({ shot: { kind: 'fade', color: { red: 0, green: 0, blue: 0 }, in: 1, hold: 1, out: 1 } });
  await set.handler({ shot: { kind: 'shake', intensity: 0.6, seconds: 1 } });
  await set.handler({ shot: { kind: 'watch', target: '@e[type=creeper,c=1]' } });

  assert(runner.sent.some((c) => c.startsWith('camera @s fov_set')), runner.sent.join(' | '));
  assert(runner.sent.some((c) => c.startsWith('camera @s fade time')), runner.sent.join(' | '));
  assert(runner.sent.some((c) => c.startsWith('camerashake add @s')), runner.sent.join(' | '));
  assert(runner.sent.some((c) => c.startsWith('camera @s target_entity')), runner.sent.join(' | '));
});

await test('camera.reset puts the camera, zoom, attachment, shake and hud back', async () => {
  const runner = fakeRunner();
  await tool('camera.reset', fakeBridge(), runner).handler({});

  for (const command of [
    'camera @s clear',
    'camera @s fov_clear',
    'camera @s detach_from_entity',
    'camerashake stop @s',
    'hud @s reset all',
  ]) {
    assert(runner.sent.includes(command), `missing ${command}: ${runner.sent.join(' | ')}`);
  }
});

await test('camera.reset switches all eleven controls back on', async () => {
  const runner = fakeRunner();
  await tool('camera.reset', fakeBridge(), runner).handler({});

  const enabled = runner.sent.filter((c) => c.endsWith(' enabled'));
  assert(enabled.length === 11, `${enabled.length} controls re-enabled, expected 11`);
});

await test('camera.reset sends exactly what a finished take restores', async () => {
  const runner = fakeRunner();
  const result = await tool('camera.reset', fakeBridge(), runner).handler({});
  assert(result.commandCount === runner.sent.length, `said ${result.commandCount}, sent ${runner.sent.length}`);
});

await test('camera.stop points at camera.reset for putting things back', async () => {
  assert(
    tool('camera.stop').description.includes('camera.reset'),
    'camera.stop no longer names the tool that undoes a take'
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
