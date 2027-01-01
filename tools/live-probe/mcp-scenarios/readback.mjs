// Whether what the tools say about the world is what the world says.
//
// Four things that were fixed against a stand-in and can only be settled here: how long one
// read takes, whether a list longer than a chat line arrives, how high the world goes, and
// what a build into unloaded chunks is answered with.
//
// Builds and summons above the player and clears up after itself. Use a world made for it.

export async function run({ call, note, log, sleep }) {
  const command = async (line) => {
    const answer = await call('world.run_command', { command: line });
    return answer.ok ? { code: answer.value.statusCode, message: answer.value.statusMessage } : { error: answer.error };
  };
  const verdicts = {};
  const check = (name, ok, detail) => {
    verdicts[name] = ok;
    log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`, JSON.stringify(detail));
  };

  const status = (await call('world.bridge_status')).value;
  note('bridge_status', status);

  const player = (await call('world.players')).value?.players?.[0];
  if (!player) return note('reading', 'No player in the world.');

  // Looked for rather than assumed: a player may be standing under a tree.
  let at = null;
  let box = null;
  for (const up of [20, 50, 90]) {
    at = { x: Math.floor(player.x), y: Math.floor(player.y) + up, z: Math.floor(player.z) };
    box = { corner1: { x: at.x - 4, y: at.y - 1, z: at.z - 4 }, corner2: { x: at.x + 4, y: at.y + 4, z: at.z + 4 } };
    const before = await call('world.read_region', box);
    const empty = before.ok && before.value.unknown === 0 && Object.values(before.value.palette).every((name) => name === 'air');
    if (empty) break;
    log(`  y+${up} is not empty: ${before.error ?? Object.values(before.value.palette).join(', ')}`);
    at = null;
  }
  if (at === null) return note('reading', 'No empty space above the player. Move and rerun.');
  note('testing_at', { ...at, dimension: player.dimension });

  // --- how long one read takes ------------------------------------------------------------------
  const times = [];
  for (let i = 0; i < 8; i++) {
    const started = performance.now();
    await call('world.get_block', { position: at });
    times.push(Math.round(performance.now() - started));
  }
  check('one block reads in well under 1.5s', Math.max(...times) < 1000, { ms: times });

  // --- lists longer than a chat line --------------------------------------------------------------
  const chest = { x: at.x - 3, y: at.y, z: at.z - 3 };
  await call('build.cube', { corner1: chest, corner2: chest, block: 'chest' });
  for (let slot = 0; slot < 27; slot++) {
    await command(`replaceitem block ${chest.x} ${chest.y} ${chest.z} slot.container ${slot} waxed_oxidized_cut_copper_stairs ${slot + 1}`);
  }
  const held = await call('world.container', { position: chest });
  check('a full chest is read slot by slot', held.ok && held.value.items.length === 27 && held.value.items.every((item) => item.amount === item.slot + 1), {
    error: held.error,
    items: held.value?.items.length,
  });

  await call('build.cube', { ...box, block: 'glass', hollow: true });
  for (let i = 0; i < 30; i++) await command(`summon sheep ひつじ${i} ${at.x} ${at.y + 1} ${at.z}`);
  await sleep(1000);
  const flock = await call('world.entities', { center: at, radius: 8, limit: 100 });
  const named = flock.value?.entities.filter((entity) => entity.type === 'minecraft:sheep') ?? [];
  check('thirty named sheep are all listed', named.length >= 30 && flock.value.returned === flock.value.entities.length, {
    error: flock.error,
    sheep: named.length,
    sample: named[0],
  });

  // --- how high the world goes ----------------------------------------------------------------------
  const range = status.heights?.[player.dimension];
  if (range === undefined) {
    check('the game says how high it goes', false, status.heights);
  } else {
    const cell = (y) => ({ corner1: { x: at.x, y, z: at.z }, corner2: { x: at.x, y, z: at.z } });
    for (const [edge, y, past] of [['top', range.max, range.max + 1], ['bottom', range.min, range.min - 1]]) {
      const original = await call('world.get_block', { position: { x: at.x, y, z: at.z } });
      const built = await call('build.cube', { ...cell(y), block: 'gold_block' });
      const read = await call('world.get_block', { position: { x: at.x, y, z: at.z } });
      check(`the ${edge} block can be built on`, read.value?.block === 'minecraft:gold_block', { y, built: built.error ?? built.value.advice, read: read.value?.block ?? read.error });
      if (original.value?.block) await command(`setblock ${at.x} ${y} ${at.z} ${original.value.block.replace('minecraft:', '')}`);

      // The game asked directly, so that a wrong answer from the add-on cannot agree with itself.
      const raw = await command(`setblock ${at.x} ${past} ${at.z} gold_block`);
      const refused = await call('build.cube', { ...cell(past), block: 'gold_block' });
      check(`one past the ${edge} is refused by both`, raw.code < 0 && !refused.ok, { y: past, game: raw, tool: refused.error ?? refused.value });
    }
  }

  // --- a build nobody can see ----------------------------------------------------------------------
  const far = await call('build.sphere', { center: { x: at.x + 20_000, y: 100, z: at.z }, radius: 8, block: 'stone', hollow: true });
  check('a build into unloaded chunks is not reported as built', far.ok && far.value.negativeCount === far.value.commandCount && far.value.advice !== null, {
    error: far.error,
    commands: far.value?.commandCount,
    codes: far.value?.negativeCodes,
    example: far.value?.negative[0]?.statusMessage,
  });

  // --- put it back -----------------------------------------------------------------------------------
  await command(`kill @e[type=sheep,x=${at.x},y=${at.y},z=${at.z},r=8]`);
  const c = box.corner1;
  const d = box.corner2;
  await command(`replaceitem block ${chest.x} ${chest.y} ${chest.z} slot.container 0 air`);
  await command(`fill ${c.x} ${c.y} ${c.z} ${d.x} ${d.y} ${d.z} air`);
  await sleep(500);
  await command(`kill @e[type=item,x=${at.x},y=${at.y},z=${at.z},r=32]`);

  note('verdicts', verdicts);
  const failed = Object.keys(verdicts).filter((name) => !verdicts[name]);
  note('reading', failed.length === 0 ? 'Everything agreed with the game.' : `Disagreed on: ${failed.join('; ')}`);
}
