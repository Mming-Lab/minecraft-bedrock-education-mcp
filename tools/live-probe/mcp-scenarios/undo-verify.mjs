// Whether a build can really be taken back, and whether plan.verify sees what is there.
//
// The stand-in in test/fake-world.mjs agrees with itself. This asks the game: that structures
// come back, which dimension a read looks in, and how long the largest check takes.
//
// Builds above the player, goes to the nether and back, and clears up. Use a world made for it.

export async function run({ call, note, log, sleep }) {
  const command = async (line) => {
    const answer = await call('world.run_command', { command: line });
    return answer.ok ? { code: answer.value.statusCode, message: answer.value.statusMessage } : { error: answer.error };
  };
  const verdicts = {};
  const check = (name, ok, detail) => {
    verdicts[name] = Boolean(ok);
    log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`, JSON.stringify(detail));
  };
  const timed = async (name, args) => {
    const started = performance.now();
    const answer = await call(name, args);
    return { ...answer, ms: Math.round(performance.now() - started) };
  };
  const at = async (x, y, z, dimension) => {
    const answer = await call('world.get_block', { position: { x, y, z }, ...(dimension ? { dimension } : {}) });
    return answer.value ?? { error: answer.error };
  };
  const cell = (x, y, z) => ({ x, y, z });

  const status = (await call('world.bridge_status')).value;
  note('bridge_status', status);
  if (!status.upToDate) return note('reading', 'Update the add-on and /reload first.');
  const player = (await call('world.players')).value.players[0];
  const [x, y, z] = [(Math.floor(player.x) >> 4) * 16, Math.floor(player.y) + 120, (Math.floor(player.z) >> 4) * 16];
  note('testing_at', { x, y, z, dimension: player.dimension });

  // --- what was there comes back --------------------------------------------------------------
  // Across a chunk border, with a torch on the far side of it from its wall.
  await command(`setblock ${x} ${y} ${z} chest`);
  await command(`replaceitem block ${x} ${y} ${z} slot.container 4 diamond 7`);
  await command(`setblock ${x + 1} ${y} ${z} oak_stairs ["weirdo_direction"=2,"upside_down_bit"=true]`);
  await command(`setblock ${x - 1} ${y + 2} ${z} stone`);
  await command(`setblock ${x} ${y + 2} ${z} torch ["torch_facing_direction"="west"]`);
  const before = [await at(x, y, z), await at(x + 1, y, z), await at(x - 1, y + 2, z), await at(x, y + 2, z)];
  const built = await timed('build.cube', { corner1: cell(x - 4, y - 1, z - 4), corner2: cell(x + 4, y + 4, z + 4), block: 'gold_block' });
  check('a build says where it went and that it can be undone', built.value?.undo.available && built.value.dimension === player.dimension, { ms: built.ms, ...built.value?.undo, error: built.error });
  check('it covered what was there', (await at(x, y, z)).block === 'minecraft:gold_block', {});
  const undone = await timed('build.undo', {});
  await sleep(500);
  const after = [await at(x, y, z), await at(x + 1, y, z), await at(x - 1, y + 2, z), await at(x, y + 2, z)];
  check('undo reports it whole', undone.value?.complete && undone.value.piecesRestored === 4, { ms: undone.ms, ...undone.value, error: undone.error });
  check('blocks and states came back, a torch across the border too', JSON.stringify(before) === JSON.stringify(after), { before: before.map((b) => b.block), after: after.map((b) => b.block) });
  const held = (await call('world.container', { position: cell(x, y, z) })).value?.items;
  check('so did what was in the chest', held?.length === 1 && held[0].amount === 7, held);
  await command(`replaceitem block ${x} ${y} ${z} slot.container 4 air`);
  await command(`fill ${x - 1} ${y} ${z} ${x + 1} ${y + 2} ${z} air`);

  const copy = await call('build.cube', { corner1: cell(x, y, z), corner2: cell(x + 2, y, z), block: 'stone' });
  const moved = await call('build.clone_region', { corner1: cell(x, y, z), corner2: cell(x + 2, y, z), destination: cell(x, y + 5, z), clone_mode: 'move' });
  const gone = (await at(x, y, z)).block;
  await call('build.undo');
  check('a moved region goes back', copy.ok && moved.value?.undo.available && gone === 'minecraft:air' && (await at(x, y, z)).block === 'minecraft:stone' && (await at(x, y + 5, z)).block === 'minecraft:air', moved.value ?? moved.error);
  await call('build.undo');
  const none = await call('build.undo');
  check('and then there is nothing left', !none.ok && /nothing to undo/.test(none.error), none.error);

  // --- checking against the plan ------------------------------------------------------------------
  const house = await call('build.batch', {
    shapes: [
      { type: 'cube', corner1: cell(x - 5, y, z - 5), corner2: cell(x + 5, y, z + 5), block: 'oak_planks' },
      { type: 'cube', corner1: cell(x - 5, y + 1, z - 5), corner2: cell(x + 5, y + 4, z + 5), block: 'stone', hollow: true },
      { type: 'cube', corner1: cell(x, y + 2, z - 5), corner2: cell(x, y + 2, z - 5), block: 'glass' },
    ],
  });
  const { planId } = house.value;
  const good = await timed('plan.verify', { planId });
  check('a build that is there matches', good.value?.matches === true, { ms: good.ms, ...good.value, error: good.error });
  await command(`setblock ${x} ${y + 2} ${z - 5} air`);
  await command(`setblock ${x + 5} ${y + 2} ${z} dirt`);
  const bad = await call('plan.verify', { planId });
  check('two faults are found where they are', bad.value?.missing === 1 && bad.value.different === 1, bad.value ?? bad.error);
  await call('build.undo');

  const ball = await timed('build.sphere', { center: cell(x, y + 40, z), radius: 30, block: 'stone', hollow: true });
  note('a wide build', { ms: ball.ms, blocks: ball.value?.blockCount, undo: ball.value?.undo, negative: ball.value?.negativeCount, error: ball.error });
  const wide = await timed('plan.verify', { planId: ball.value?.planId });
  check('the largest check finishes inside a minute', wide.ok && wide.ms < 45_000, { ms: wide.ms, ...wide.value, examples: undefined, error: wide.error });
  const unballed = await timed('build.undo', {});
  check('a wide build is undone', unballed.value?.complete, { ms: unballed.ms, ...unballed.value, error: unballed.error });
  check('nothing of it is left', (await at(x, y + 70, z)).block === 'minecraft:air', {});

  // --- the other dimension ---------------------------------------------------------------------------
  const here = await call('build.cube', { corner1: cell(x, y, z), corner2: cell(x, y, z), block: 'gold_block' });
  await command('execute in nether run tp @s 0 100 0');
  try {
    await sleep(6000);
    const there = (await call('world.players')).value.players[0];
    const [nx, nz] = [Math.floor(there.x), Math.floor(there.z) + 2];
    const original = await at(nx, 110, nz);
    check('a read looks where the player is', there.dimension === 'nether' && original.dimension === 'nether', original);
    const refused = await call('build.undo');
    check('undo will not reach into another dimension', here.ok && !refused.ok && /overworld.*nether/.test(refused.error), refused.error);
    const gold = await call('build.cube', { corner1: cell(nx, 110, nz), corner2: cell(nx, 110, nz), block: 'gold_block' });
    check('a build in the nether is read back without naming it', gold.value?.dimension === 'nether' && (await at(nx, 110, nz)).block === 'minecraft:gold_block', gold.value?.undo ?? gold.error);
    const seen = await call('plan.verify', { planId: gold.value?.planId });
    check('and verified there', seen.value?.matches === true && seen.value.dimension === 'nether', seen.value ?? seen.error);
    const high = await call('build.cube', { corner1: cell(nx, 126, nz), corner2: cell(nx, 129, nz), block: 'gold_block' });
    check('the nether\'s own ceiling is the limit', !high.ok && /127/.test(high.error), high.error ?? high.value);
    await call('build.undo');
    check('and undone there', (await at(nx, 110, nz)).block === original.block, original.block);
  } finally {
    await command(`execute in overworld run tp @s ${player.x} ${player.y} ${player.z}`);
    await sleep(4000);
  }
  await call('build.undo');
  check('back home the earlier build can still be undone', (await at(x, y, z)).block === 'minecraft:air', {});

  note('verdicts', verdicts);
  note('result', `${Object.values(verdicts).filter(Boolean).length} of ${Object.keys(verdicts).length}`);
}
