// The pictures in the README: a drawing of a plan, and the same plan standing in the game.
//
// Works a lighthouse on a floating island out with dryRun, saves what plan.preview draws,
// places that plan, checks it with plan.verify, and holds the camera on it for half a minute so
// a screenshot can be taken by hand. Then build.undo takes it away. It is the order the
// instructions tell a model to work in, run once for real.
//
// Needs fifty blocks of empty air above the player.

import fs from 'node:fs';
import path from 'node:path';

const HOLD_SECONDS = 30;

export async function run({ call, note, log, dump, sleep }) {
  const must = async (name, args) => {
    const answer = await call(name, args);
    if (!answer.ok) throw new Error(`${name}: ${answer.error}`);
    return answer;
  };
  const command = (line) => must('world.run_command', { command: line });

  const player = (await must('world.players')).value.players[0];
  if (!player) return note('reading', 'No player in the world.');
  const home = { x: Math.floor(player.x), y: Math.floor(player.y), z: Math.floor(player.z) };
  const c = { x: home.x, y: home.y + 55, z: home.z };
  const at = (dx, dy, dz) => ({ x: c.x + dx, y: c.y + dy, z: c.z + dz });
  const disc = (dx, dy, dz, radius, height, block, hollow) =>
    ({ type: 'cylinder', center: at(dx, dy, dz), radius, height, block, ...(hollow && { hollow }) });
  const box = (a, b, block, hollow) =>
    ({ type: 'cube', corner1: at(...a), corner2: at(...b), block, ...(hollow && { hollow }) });

  const shapes = [
    // The island, widest at the top.
    disc(0, -9, 0, 3, 2, 'stone'), disc(0, -7, 0, 7, 2, 'stone'), disc(0, -5, 0, 11, 2, 'stone'),
    disc(0, -3, 0, 14, 2, 'dirt'), disc(0, -1, 0, 16, 1, 'dirt'), disc(0, 0, 0, 17, 1, 'grass_block'),
    // The tower in bands, its stairs, the gallery, the lamp and the roof.
    ...[0, 1, 2, 3].map((n) => disc(5, 1 + n * 4, -3, 4, 4, n % 2 ? 'white_concrete' : 'red_concrete', true)),
    { type: 'helix', center: at(5, 1, -3), radius: 6, height: 16, turns: 1.5, block: 'stone_bricks' },
    disc(5, 17, -3, 6, 1, 'stone_bricks'),
    disc(5, 18, -3, 3, 4, 'glass', true), box([5, 18, -3], [5, 21, -3], 'sea_lantern'),
    { type: 'cone', center: at(5, 22, -3), radius: 4, height: 5, block: 'red_concrete' },
    // A cottage with a gable roof, a door and two windows.
    box([-12, 1, -3], [-4, 4, 3], 'oak_planks', true),
    {
      type: 'prism', base: at(-13, 5, 0), axis: 'x', height: 11, block: 'dark_oak_planks',
      crossSection: [{ u: 0, v: -4 }, { u: 0, v: 4 }, { u: 4, v: 0 }],
    },
    box([-8, 1, 3], [-8, 2, 3], 'air'), box([-11, 2, 3], [-10, 3, 3], 'glass'), box([-6, 2, 3], [-5, 3, 3], 'glass'),
    // A path to the tower, and a tree.
    { type: 'curve', start: at(-8, 0, 4), end: at(5, 0, 2), controlPoints: [at(-4, 0, 11)], block: 'gravel' },
    { type: 'line', start: at(5, 1, 10), end: at(5, 5, 10), block: 'oak_log' },
    { type: 'sphere', center: at(5, 7, 10), radius: 3, block: 'oak_leaves' },
  ];

  const plan = (await must('build.batch', { shapes, dryRun: true })).value;
  note('plan', { blocks: plan.blockCount, commands: plan.commandCount });
  const drawing = await must('plan.preview', { planId: plan.planId, view: 'front', size: 512 });
  fs.writeFileSync(path.join(dump, 'preview.png'), Buffer.from(drawing.image, 'base64'));

  await command('time set 2000');
  await command('weather clear');
  await command('gamemode spectator @s');
  try {
    const placed = (await must('plan.place', { planId: plan.planId })).value;
    note('placed', { unsent: placed.unsentCount, negative: placed.negativeCount, advice: placed.advice });
    await sleep(1500);
    const seen = (await must('plan.verify', { planId: plan.planId })).value;
    note('verify', seen);

    const take = (await must('camera.shoot', {
      shots: [
        { kind: 'move', pos: at(-14, 17, 42), facing: at(0, 7, 0), seconds: 0 },
        { kind: 'hold', seconds: HOLD_SECONDS },
      ],
    })).value;
    log(`HOLDING for ${HOLD_SECONDS}s`, JSON.stringify(take));
    await sleep((HOLD_SECONDS + 3) * 1000);
    note('take', (await must('camera.status')).value);
  } finally {
    await command(`tp @s ${home.x} ${home.y} ${home.z}`);
    await sleep(2000);
    note('undo', await call('build.undo'));
    await call('camera.reset');
    await command('gamemode creative @s');
  }
  const left = (await must('world.read_region', { corner1: at(-7, -2, -7), corner2: at(8, 13, 8) })).value;
  note('left_behind', { unknown: left.unknown, palette: left.palette });
}
