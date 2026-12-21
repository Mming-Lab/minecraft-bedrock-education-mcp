// Turning a list of shots into a timeline of commands on ticks.
//
//   node test/camera-shots.test.mjs
//
// This is where every decision about filming lives, and it lives here rather than in the
// add-on on purpose. `camera ... ease 7` returns the instant the game receives it and
// interpolates for seven seconds in the background, so whoever sends the next shot has to
// wait - and a model has no way to wait. Sending the next one early does not break the motion,
// it silently cuts the shot short, which is why a 7-second shot has never actually been seven
// seconds.
//
// The waiting therefore happens inside the game, where `system.runTimeout` can count ticks.
// But the add-on only runs inside Minecraft, so anything it decides cannot be tested. So it
// decides nothing: the whole timeline is compiled here, down to a flat list of
// "at tick N, run these commands", and the add-on plays it back without reading it.
//
// That makes every rule below testable without a game: the command spellings, the input
// permissions, the rounding of seconds onto ticks, and the one that matters most for a
// recording - that nothing in a timeline says anything on screen.

import { compileTimeline, flattenSteps, regroupEntries, EASE_IDS } from '../dist/camera/shots.js';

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

/** Every command in a compiled timeline, in the order it will run. */
const allCommands = (compiled) => compiled.steps.flatMap((step) => step.commands);

const AT = { x: 10, y: 70, z: -20 };
const LOOK = { x: 0, y: 64, z: 0 };

/** The smallest timeline that compiles: one shot, nothing switched on. */
function one(shot, extra = {}) {
  return compileTimeline({
    shots: [shot],
    follow: false,
    filming: false,
    restore: false,
    ...extra,
  });
}

console.log('camera shots');

// --- the move shot ---------------------------------------------------------------------------

test('a move shot compiles to one camera set free ease command', () => {
  const compiled = one({ kind: 'move', pos: AT, facing: LOOK, seconds: 7, ease: 'in_out_sine' });
  const commands = allCommands(compiled);

  assert(commands.length === 1, commands.join(' | '));
  assert(
    commands[0] === 'camera @s set minecraft:free ease 7 in_out_sine pos 10 70 -20 facing 0 64 0',
    commands[0]
  );
});

test('a move with rot turns instead of looking at a point', () => {
  const commands = allCommands(
    one({ kind: 'move', pos: AT, rot: { pitch: 12, yaw: -130 }, seconds: 2 })
  );
  assert(commands[0].endsWith('rot 12 -130'), commands[0]);
});

test('facing and rot together are rejected', () => {
  assertThrows(
    () => one({ kind: 'move', pos: AT, facing: LOOK, rot: { pitch: 0, yaw: 0 }, seconds: 1 }),
    'a shot that both looks at a point and sets an angle'
  );
});

test('neither facing nor rot keeps the current direction', () => {
  const commands = allCommands(one({ kind: 'move', pos: AT, seconds: 3 }));
  assert(!commands[0].includes('facing'), commands[0]);
  assert(!commands[0].includes('rot'), commands[0]);
  assert(commands[0].endsWith('pos 10 70 -20'), commands[0]);
});

test('a move of zero seconds is a cut, not an ease', () => {
  const commands = allCommands(one({ kind: 'move', pos: AT, facing: LOOK, seconds: 0 }));
  assert(!commands[0].includes('ease'), commands[0]);
});

test('the default ease is named rather than left to the game', () => {
  const commands = allCommands(one({ kind: 'move', pos: AT, seconds: 1 }));
  assert(/ease 1 [a-z_]+ /.test(commands[0]), commands[0]);
});

// --- easing ----------------------------------------------------------------------------------

test('there are 32 ease names and they are the MakeCode ones', () => {
  assert(EASE_IDS.length === 32, `${EASE_IDS.length} ease names`);
  assert(EASE_IDS[0] === 'linear', EASE_IDS[0]);
  assert(EASE_IDS[1] === 'spring', EASE_IDS[1]);
  assert(EASE_IDS.includes('in_out_elastic'), 'in_out_elastic is missing');
  assert(EASE_IDS.includes('in_out_sine'), 'in_out_sine is missing');
});

test('an unknown ease name is rejected before it reaches the game', () => {
  assertThrows(
    () => one({ kind: 'move', pos: AT, seconds: 1, ease: 'in_out_sineee' }),
    'a misspelled ease'
  );
});

// --- the clock -------------------------------------------------------------------------------

test('shots run back to back: the second starts where the first ends', () => {
  const compiled = compileTimeline({
    shots: [
      { kind: 'move', pos: AT, seconds: 7 },
      { kind: 'move', pos: LOOK, seconds: 6 },
    ],
    follow: false,
    filming: false,
    restore: false,
  });

  assert(compiled.steps[0].tick === 0, `first at ${compiled.steps[0].tick}`);
  assert(compiled.steps[1].tick === 140, `second at ${compiled.steps[1].tick}, expected 140`);
  assert(compiled.totalTicks === 260, `total ${compiled.totalTicks}`);
});

test('hold emits no command but advances the clock', () => {
  const compiled = compileTimeline({
    shots: [
      { kind: 'move', pos: AT, seconds: 1 },
      { kind: 'hold', seconds: 2 },
      { kind: 'move', pos: LOOK, seconds: 1 },
    ],
    follow: false,
    filming: false,
    restore: false,
  });

  assert(allCommands(compiled).length === 2, allCommands(compiled).join(' | '));
  const last = compiled.steps[compiled.steps.length - 1];
  assert(last.tick === 20 + 40, `the shot after the hold is at ${last.tick}, expected 60`);
});

test('a fade occupies all three of its stages on the clock', () => {
  const compiled = one({ kind: 'fade', color: { red: 0, green: 0, blue: 0 }, in: 2, hold: 2, out: 1 });
  assert(compiled.totalTicks === 100, `total ${compiled.totalTicks}, expected 5 seconds`);
});

test('watch and ride take no time', () => {
  const compiled = one({ kind: 'watch', target: '@e[type=creeper,c=1]' });
  assert(compiled.totalTicks === 0, `total ${compiled.totalTicks}`);
});

test('an empty shots array throws', () => {
  assertThrows(
    () => compileTimeline({ shots: [], follow: false, filming: false, restore: false }),
    'a timeline with no shots'
  );
});

// --- rounding onto ticks ---------------------------------------------------------------------

test('0.01 seconds rounds up to one tick rather than vanishing', () => {
  const compiled = one({ kind: 'move', pos: AT, seconds: 0.01 });
  assert(compiled.totalTicks === 1, `${compiled.totalTicks} ticks`);
});

test('requestedSeconds and roundedSeconds differ when rounding happened', () => {
  const compiled = one({ kind: 'move', pos: AT, seconds: 0.01 });
  assert(compiled.requestedSeconds === 0.01, `requested ${compiled.requestedSeconds}`);
  assert(compiled.roundedSeconds === 0.05, `rounded ${compiled.roundedSeconds}`);
});

test('a whole number of ticks is not reported as rounded', () => {
  const compiled = one({ kind: 'move', pos: AT, seconds: 7 });
  assert(compiled.requestedSeconds === compiled.roundedSeconds, 'it claimed to have rounded');
});

test('the game is told the rounded duration, so its easing and the clock agree', () => {
  const commands = allCommands(one({ kind: 'move', pos: AT, seconds: 0.01 }));
  assert(commands[0].includes('ease 0.05 '), commands[0]);
});

// --- ranges ----------------------------------------------------------------------------------

test('a fade stage longer than 10 seconds is rejected', () => {
  const colour = { red: 0, green: 0, blue: 0 };
  assertThrows(() => one({ kind: 'fade', color: colour, in: 11, hold: 1, out: 1 }), 'an 11s fade in');
  assertThrows(() => one({ kind: 'fade', color: colour, in: 1, hold: 11, out: 1 }), 'an 11s hold');
  assertThrows(() => one({ kind: 'fade', color: colour, in: 1, hold: 1, out: 11 }), 'an 11s fade out');
});

test('fov outside 30 to 110 is rejected', () => {
  assertThrows(() => one({ kind: 'fov', degrees: 20, seconds: 1 }), 'fov 20');
  assertThrows(() => one({ kind: 'fov', degrees: 120, seconds: 1 }), 'fov 120');
});

test('a fade is sent as three times and three colour channels', () => {
  const commands = allCommands(
    one({ kind: 'fade', color: { red: 255, green: 128, blue: 0 }, in: 2, hold: 2, out: 1 })
  );
  assert(commands[0] === 'camera @s fade time 2 2 1 color 255 128 0', commands[0]);
});

// --- follow, filming, restore ------------------------------------------------------------------

test('follow adds a tp to the shot end position before each move', () => {
  const compiled = one({ kind: 'move', pos: AT, facing: LOOK, seconds: 1 }, { follow: true });
  const commands = allCommands(compiled);

  assert(commands.length === 2, commands.join(' | '));
  assert(commands[0] === 'tp @s 10 70 -20', commands[0]);
  assert(commands[1].startsWith('camera @s set'), commands[1]);
});

test('follow false adds no tp', () => {
  const commands = allCommands(one({ kind: 'move', pos: AT, seconds: 1 }, { follow: false }));
  assert(!commands.some((c) => c.startsWith('tp ')), commands.join(' | '));
});

test('follow does not teleport for a shot that has no position', () => {
  const commands = allCommands(one({ kind: 'hold', seconds: 1 }, { follow: true }));
  assert(!commands.some((c) => c.startsWith('tp ')), commands.join(' | '));
});

test('filming hides the hud and drops movement, camera, jump and sneak', () => {
  const compiled = one({ kind: 'move', pos: AT, seconds: 1 }, { filming: true });
  const first = compiled.steps[0];

  assert(first.tick === 0, `the prologue is at ${first.tick}`);
  assert(first.commands.includes('hud @s hide all'), first.commands.join(' | '));
  for (const id of ['movement', 'camera', 'jump', 'sneak']) {
    assert(
      first.commands.includes(`inputpermission set @s ${id} disabled`),
      `${id} was not disabled: ${first.commands.join(' | ')}`
    );
  }
});

test('restore puts the camera, fov, attachment, shake and hud back at the end', () => {
  const compiled = one({ kind: 'move', pos: AT, seconds: 1 }, { restore: true });
  const last = compiled.steps[compiled.steps.length - 1];

  assert(last.tick === 20, `the epilogue is at ${last.tick}, expected the end`);
  for (const command of [
    'camera @s clear',
    'camera @s fov_clear',
    'camera @s detach_from_entity',
    'camerashake stop @s',
    'hud @s reset all',
  ]) {
    assert(last.commands.includes(command), `missing ${command}: ${last.commands.join(' | ')}`);
  }
});

test('restore switches all eleven controls back on, not only the four filming took', () => {
  const compiled = one({ kind: 'move', pos: AT, seconds: 1 }, { restore: true });
  const last = compiled.steps[compiled.steps.length - 1];
  const enabled = last.commands.filter((c) => c.endsWith(' enabled'));
  assert(enabled.length === 11, `${enabled.length} controls re-enabled, expected 11`);
});

// --- the rule that protects the recording -------------------------------------------------------

test('nothing in a timeline says anything on screen', () => {
  const compiled = compileTimeline({
    shots: [
      { kind: 'move', pos: AT, facing: LOOK, seconds: 2 },
      { kind: 'hold', seconds: 1 },
      { kind: 'fov', degrees: 40, seconds: 1 },
      { kind: 'shake', intensity: 0.6, seconds: 1 },
      { kind: 'fade', color: { red: 0, green: 0, blue: 0 }, in: 1, hold: 1, out: 1 },
      { kind: 'watch', target: '@e[type=creeper,c=1]' },
      { kind: 'ride', target: '@e[type=minecart,c=1]' },
    ],
    follow: true,
    filming: true,
    restore: true,
  });

  for (const command of allCommands(compiled)) {
    assert(
      !/^(say|tell|msg|w|me|title|titleraw|tellraw)\b/.test(command),
      `this would appear on screen during a take: ${command}`
    );
  }
});

// --- flattening, so a part can be cut anywhere ------------------------------------------------
// Measured on Education Edition: a /scriptevent command line of 281 characters arrives and one
// of 481 does not, and going over does not drop the request - it stops the connection answering
// anything at all. A step is therefore too coarse a unit to split on: `restore` alone is
// sixteen commands, about 670 characters, and no budget that small can hold one.

test('flattening turns a step into one entry per command', () => {
  const entries = flattenSteps([{ tick: 0, commands: ['a', 'b'] }, { tick: 40, commands: ['c'] }]);
  assert(entries.length === 3, JSON.stringify(entries));
  assert(JSON.stringify(entries[0]) === '[0,"a"]', JSON.stringify(entries[0]));
  assert(JSON.stringify(entries[2]) === '[40,"c"]', JSON.stringify(entries[2]));
});

test('regrouping puts the steps back exactly as they were', () => {
  const steps = [
    { tick: 0, commands: ['a', 'b', 'c'] },
    { tick: 40, commands: ['d'] },
    { tick: 120, commands: ['e', 'f'] },
  ];
  const back = regroupEntries(flattenSteps(steps));
  assert(JSON.stringify(back) === JSON.stringify(steps), JSON.stringify(back));
});

test('regrouping survives a split in the middle of a step', () => {
  const steps = [{ tick: 0, commands: ['a', 'b', 'c', 'd'] }];
  const entries = flattenSteps(steps);
  const back = regroupEntries([...entries.slice(0, 2), ...entries.slice(2)]);
  assert(JSON.stringify(back) === JSON.stringify(steps), JSON.stringify(back));
});

test('the order of commands within a tick is kept', () => {
  // follow puts a teleport before the camera move; swapping them films the wrong place.
  const steps = [{ tick: 0, commands: ['tp @s 1 2 3', 'camera @s set minecraft:free pos 1 2 3'] }];
  const back = regroupEntries(flattenSteps(steps));
  assert(back[0].commands[0].startsWith('tp '), JSON.stringify(back[0].commands));
});

test('a real take flattens to one entry per command, restore included', () => {
  const compiled = compileTimeline({
    shots: [{ kind: 'move', pos: AT, facing: LOOK, seconds: 2 }],
    follow: true,
    filming: true,
    restore: true,
  });
  const entries = flattenSteps(compiled.steps);
  const commands = compiled.steps.reduce((n, step) => n + step.commands.length, 0);
  assert(entries.length === commands, `${entries.length} entries for ${commands} commands`);
  assert(entries.every((entry) => entry.length === 2 && typeof entry[1] === 'string'), 'bad entry shape');
});

test('a target selector that is not a selector is rejected', () => {
  assertThrows(() => one({ kind: 'watch', target: 'Steve; say hello' }), 'a selector with a space');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
