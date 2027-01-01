// What the game offers for putting a build back, and where commands land.
//
// Measures, rather than checks: nothing here passes or fails. Written before deciding how undo
// should work, because that turns on what /structure does in this edition.

export async function run({ call, note, sleep }) {
  const command = async (line) => {
    const started = performance.now();
    const answer = await call('world.run_command', { command: line });
    const ms = Math.round(performance.now() - started);
    return answer.ok ? { code: answer.value.statusCode, message: answer.value.statusMessage, ms } : { error: answer.error, ms };
  };
  const block = async (x, y, z, dimension) => {
    const answer = await call('world.get_block', { position: { x, y, z }, ...(dimension ? { dimension } : {}) });
    return answer.ok ? { block: answer.value.block, states: answer.value.states } : answer.error;
  };
  const player = (await call('world.players')).value.players[0];
  const [x, y, z] = [Math.floor(player.x), Math.floor(player.y) + 120, Math.floor(player.z)];
  const box = (dx, dy, dz) => `${x} ${y} ${z} ${x + dx} ${y + dy} ${z + dz}`;

  // --- a small thing with everything that is easy to lose ------------------------------------
  await command(`setblock ${x} ${y} ${z} chest`);
  await command(`replaceitem block ${x} ${y} ${z} slot.container 4 diamond 7`);
  await command(`setblock ${x + 1} ${y} ${z} oak_stairs ["weirdo_direction"=2,"upside_down_bit"=true]`);
  const before = [await block(x, y, z), await block(x + 1, y, z)];
  note('save', await command(`structure save mcpundo:a ${box(7, 7, 7)} false memory`));
  note('overwrite', await command(`fill ${box(7, 7, 7)} stone`));
  note('load', await command(`structure load mcpundo:a ${x} ${y} ${z}`));
  await sleep(300);
  note('before', before);
  note('after', [await block(x, y, z), await block(x + 1, y, z)]);
  note('chest', (await call('world.container', { position: { x, y, z } })).value?.items);
  note('air_restored', await block(x + 5, y + 5, z + 5));
  note('litter', (await call('world.entities', { center: { x, y, z }, radius: 16 })).value?.entities.map((e) => e.type));
  note('delete', await command('structure delete mcpundo:a'));
  note('load_deleted', await command(`structure load mcpundo:a ${x} ${y} ${z}`));
  await command(`replaceitem block ${x} ${y} ${z} slot.container 4 air`);
  await command(`fill ${box(7, 7, 7)} air`);

  // --- how big, how fast ------------------------------------------------------------------------
  for (const size of [32, 48, 64, 65]) {
    const d = size - 1;
    const from = `${x - (size >> 1)} ${y} ${z - (size >> 1)}`;
    const to = `${x - (size >> 1) + d} ${y + d} ${z - (size >> 1) + d}`;
    note(`save_${size}`, await command(`structure save mcpundo:b${size} ${from} ${to} false memory`));
    note(`load_${size}`, await command(`structure load mcpundo:b${size} ${from}`));
    await command(`structure delete mcpundo:b${size}`);
  }
  note('save_tall', await command(`structure save mcpundo:t ${x} -512 ${z} ${x + 3} 511 ${z + 3} false memory`));
  await command('structure delete mcpundo:t');
  const many = performance.now();
  const wave = await Promise.all(Array.from({ length: 32 }, (_, i) => command(`structure save mcpundo:w${i} ${x - 32 + (i % 8) * 8} ${y + (i >> 3) * 8} ${z} ${x - 25 + (i % 8) * 8} ${y + 7 + (i >> 3) * 8} ${z + 7} false memory`)));
  note('thirty_two_at_once', { ms: Math.round(performance.now() - many), codes: [...new Set(wave.map((r) => r.code ?? r.error))] });
  for (let i = 0; i < 32; i++) await command(`structure delete mcpundo:w${i}`);

  // --- where nothing is loaded --------------------------------------------------------------------
  note('save_unloaded', await command(`structure save mcpundo:u ${x + 20000} 100 ${z} ${x + 20007} 107 ${z + 7} false memory`));
  note('load_unloaded', await command(`structure load mcpundo:u ${x + 20000} 100 ${z}`));
  await command('structure delete mcpundo:u');

  // --- which dimension a command lands in ------------------------------------------------------------
  note('go_to_nether', await command('execute in nether run tp @s 0 100 0'));
  try {
    await sleep(6000);
    const there = (await call('world.players')).value.players[0];
    note('now_in', { dimension: there.dimension, x: there.x, y: there.y, z: there.z });
    const at = [Math.floor(there.x), 110, Math.floor(there.z) + 2];
    const kept = await block(...at, 'nether');
    const built = await call('build.cube', { corner1: { x: at[0], y: at[1], z: at[2] }, corner2: { x: at[0], y: at[1], z: at[2] }, block: 'gold_block' });
    note('build_in_nether', { kept, negative: built.value?.negativeCount, advice: built.value?.advice, error: built.error });
    note('read_by_default', await block(...at));
    note('read_nether', await block(...at, 'nether'));
    note('execute_in_overworld', await command(`execute in overworld run setblock ${x} ${y} ${z} gold_block`));
    note('landed_overworld', await block(x, y, z, 'overworld'));
    await command(`execute in overworld run setblock ${x} ${y} ${z} air`);
    if (kept.block) await command(`setblock ${at.join(' ')} ${kept.block.replace('minecraft:', '')}`);
  } finally {
    note('come_back', await command(`execute in overworld run tp @s ${player.x} ${player.y} ${player.z}`));
  }
}
