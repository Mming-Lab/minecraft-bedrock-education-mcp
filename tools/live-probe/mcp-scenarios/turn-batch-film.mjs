// The placing and filming fixes that only had a stand-in's word for them.
//
//   batch  - shapes, ladders and overlaps in one call, and more blocks than one call used to
//            survive: past about 120,000 it placed them and then failed with a stack overflow.
//   rotate - a turned shape lands where the arithmetic says, and a large one does not overflow.
//   camera - a take lasts as long as it says, and a long list of refusals arrives whole. That
//            list used to go out as one chat line, and past about 480 characters a line vanishes.
//
// Builds high above the player, out of a world made for it, and clears up after itself. Takes
// over the player's view for about fifteen seconds.

export async function run({ call, note, log, sleep }) {
  const command = async (line) => {
    const answer = await call('world.run_command', { command: line });
    return answer.ok ? { code: answer.value.statusCode, message: answer.value.statusMessage } : { error: answer.error };
  };
  const verdicts = {};
  const check = (name, ok, detail) => {
    verdicts[name] = ok === true;
    log(`  ${ok === true ? 'ok  ' : 'FAIL'} ${name}`, JSON.stringify(detail));
  };
  /** Every block of a box that is not air, as "x,y,z" -> name. */
  const readBox = async (a, b) => {
    const answer = await call('world.read_region', { corner1: a, corner2: b });
    if (!answer.ok) throw new Error(answer.error);
    if (answer.value.unknown > 0) throw new Error(`${answer.value.unknown} blocks could not be read`);
    const { origin, layers, palette } = answer.value;
    const found = new Map();
    for (const { y, rows } of layers) {
      rows.forEach((row, dz) => [...row].forEach((symbol, dx) => {
        if (symbol !== '.') found.set(`${origin.x + dx},${y},${origin.z + dz}`, palette[symbol].replace('minecraft:', ''));
      }));
    }
    return found;
  };
  const sent = ({ ok, value, error }) =>
    ok ? { blocks: value.blockCount, commands: value.commandCount, unsent: value.unsentCount, negative: value.negativeCount, advice: value.advice } : { error };
  const landed = (answer) => answer.ok && answer.value.unsentCount === 0 && answer.value.negativeCount === 0 && answer.value.advice === null;

  const status = (await call('world.bridge_status')).value;
  const player = (await call('world.players')).value?.players?.[0];
  if (!player) return note('reading', 'No player in the world.');
  const heights = status.heights[player.dimension];
  note('player', { x: player.x, y: player.y, z: player.z, heights });
  const home = { x: Math.floor(player.x), y: Math.floor(player.y), z: Math.floor(player.z) };

  // The ball is 81 tall, so its middle goes as high as the world lets it.
  const R = 40;
  const ball = { x: home.x, y: Math.min(heights.max - R, home.y + 236), z: home.z };
  const small = { x: home.x, y: ball.y - R - 30, z: home.z };
  note('testing_at', { ball, small });
  const spot = (dx, dy, dz) => ({ x: small.x + dx, y: small.y + dy, z: small.z + dz });
  const clear = async (centre, half) => {
    // One chunk column at a time. A /fill that touches a single unloaded chunk is refused whole,
    // and the corners of a box this wide are further out than the ball ever was.
    const low = { x: centre.x - half, z: centre.z - half };
    const high = { x: centre.x + half, z: centre.z + half };
    for (let x = low.x; x <= high.x; x = (Math.floor(x / 16) + 1) * 16) {
      for (let z = low.z; z <= high.z; z = (Math.floor(z / 16) + 1) * 16) {
        const toX = Math.min(high.x, Math.floor(x / 16) * 16 + 15);
        const toZ = Math.min(high.z, Math.floor(z / 16) * 16 + 15);
        await command(`fill ${x} ${centre.y - half} ${z} ${toX} ${Math.min(heights.max, centre.y + half)} ${toZ} air`);
      }
    }
  };

  const occupied = await readBox(spot(-7, -7, -7), spot(7, 7, 7));
  if (occupied.size > 0) return note('reading', `There is something in the way: ${[...new Set(occupied.values())].join(', ')}`);

  try {
    // --- batch ----------------------------------------------------------------------------------
    const mixed = await call('build.batch', {
      shapes: [
        { type: 'cube', corner1: spot(0, 0, 0), corner2: spot(2, 0, 0), block: 'gold_block' },
        { type: 'cube', corner1: spot(0, 0, 0), corner2: spot(0, 4, 0), block: 'stone' },
        { type: 'cube', corner1: spot(0, 0, 1), corner2: spot(0, 4, 1), block: 'ladder', states: { facing_direction: 3 } },
      ],
    });
    await sleep(500);
    const wall = await readBox(spot(-7, -7, -7), spot(7, 7, 7));
    const kinds = (name) => [...wall.values()].filter((value) => value === name).length;
    check('a batch puts up walls, ladders and overlaps as reported', landed(mixed) && kinds('stone') === 5 && kinds('ladder') === 5 && kinds('gold_block') === 2 && mixed.value.overwrittenCount === 1, {
      ...sent(mixed), stone: kinds('stone'), ladder: kinds('ladder'), gold: kinds('gold_block'),
    });
    await clear(small, 7);

    // --- rotate ---------------------------------------------------------------------------------
    //
    // An L, which looks different after every turn, and the expected cells worked out here by
    // hand: counter-clockwise seen from above takes east to north, so (dx, dz) goes to (dz, -dx).
    const arm = [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0], [4, 0, 0], [5, 0, 0], [5, 0, 1], [5, 0, 2], [0, 1, 0], [0, 2, 0]];
    const ell = await call('build.batch', {
      dryRun: true,
      shapes: [
        { type: 'cube', corner1: spot(0, 0, 0), corner2: spot(5, 0, 0), block: 'stone' },
        { type: 'cube', corner1: spot(5, 0, 0), corner2: spot(5, 0, 2), block: 'stone' },
        { type: 'cube', corner1: spot(0, 0, 0), corner2: spot(0, 2, 0), block: 'stone' },
      ],
    });
    const turned = await call('build.rotate', { planId: ell.value?.planId, origin: spot(0, 0, 0), axis: 'y', degrees: 90 });
    const found = await readBox(spot(-7, -7, -7), spot(7, 7, 7));
    const expected = arm.map(([dx, dy, dz]) => `${small.x + dz},${small.y + dy},${small.z - dx}`).sort();
    check('a quarter turn lands where it should', landed(turned) && turned.value.exact && turned.value.lost === 0 && JSON.stringify([...found.keys()].sort()) === JSON.stringify(expected), {
      ...sent(turned), expected: expected.length, found: found.size, first: [...found.keys()].sort()[0],
    });
    await clear(small, 7);

    const slanted = await call('build.rotate', { planId: ell.value?.planId, origin: spot(0, 0, 0), axis: 'y', degrees: 45 });
    const seen = await readBox(spot(-7, -7, -7), spot(7, 7, 7));
    check('a turn of 45 reports the number of blocks that are there', landed(slanted) && !slanted.value.exact && seen.size === slanted.value.blockCount, { ...sent(slanted), lost: slanted.value?.lost, found: seen.size });
    await clear(small, 7);

    // --- more blocks than the old code survived ---------------------------------------------------
    const slices = async (name) => {
      let wrong = 0;
      for (const plane of ['x', 'z']) {
        for (const [low, high] of [[-41, 0], [1, 41]]) {
          const at = (along, dy) => (plane === 'x' ? { x: ball.x + along, y: ball.y + dy, z: ball.z } : { x: ball.x, y: ball.y + dy, z: ball.z + along });
          const top = Math.min(R, heights.max - ball.y);
          const cells = await readBox(at(low, -R), at(high, top));
          for (let along = low; along <= high; along++) {
            for (let dy = -R; dy <= top; dy++) {
              const { x, y, z } = at(along, dy);
              const distance = Math.hypot(along, dy);
              const block = cells.get(`${x},${y},${z}`);
              // The rim is left out: which side of it a block falls is the generator's choice.
              if (distance <= R - 1 && block !== name) wrong++;
              if (distance >= R + 1 && block !== undefined) wrong++;
            }
          }
        }
      }
      return wrong;
    };
    const timed = async (name, args) => {
      const started = performance.now();
      const answer = await call(name, args);
      return { answer, seconds: Math.round((performance.now() - started) / 100) / 10 };
    };

    const big = await timed('build.batch', {
      shapes: [
        { type: 'sphere', center: ball, radius: R, block: 'stone' },
        { type: 'sphere', center: ball, radius: 3, block: 'stone' },
      ],
    });
    await sleep(1500);
    const bigWrong = big.answer.ok ? await slices('stone') : null;
    check('a batch of over 250,000 blocks is built and answered', landed(big.answer) && big.answer.value.blockCount > 250_000 && bigWrong === 0, { ...sent(big.answer), seconds: big.seconds, wrong: bigWrong });

    if (big.answer.ok) {
      const spun = await timed('build.rotate', { planId: big.answer.value.planId, origin: ball, axis: 'y', degrees: 90, block: 'glass' });
      await sleep(1500);
      const spunWrong = spun.answer.ok ? await slices('glass') : null;
      check('so is a turn of the same size', landed(spun.answer) && spunWrong === 0, { ...sent(spun.answer), seconds: spun.seconds, wrong: spunWrong });
    }
  } finally {
    await clear(small, 7);
    await clear(ball, R + 1);
  }
  const left = await readBox({ ...ball, x: ball.x - R, y: ball.y - R }, { ...ball, x: ball.x + R, y: ball.y + 9 });
  check('nothing is left behind', left.size === 0, { blocks: left.size });

  // --- camera -----------------------------------------------------------------------------------------
  const finished = async (limit) => {
    const started = performance.now();
    let state;
    do {
      await sleep(250);
      state = await call('camera.status');
    } while ((!state.ok || state.value.playing) && performance.now() - started < limit);
    return state;
  };
  const eye = (dx, dy, dz) => ({ x: home.x + dx, y: home.y + dy, z: home.z + dz });
  try {
    const started = performance.now();
    const take = await call('camera.shoot', {
      follow: false,
      shots: [
        { kind: 'move', pos: eye(12, 30, 12), facing: home, seconds: 0 },
        { kind: 'move', pos: eye(-12, 30, 12), facing: home, seconds: 3 },
        { kind: 'fov', degrees: 40, seconds: 1 },
        { kind: 'hold', seconds: 1 },
        { kind: 'move', pos: eye(-12, 30, -12), facing: home, seconds: 3 },
      ],
    });
    const end = await finished(20_000);
    const seconds = Math.round((performance.now() - started) / 100) / 10;
    check('an eight second take lasts eight seconds and nothing in it is refused', take.ok && end.ok && !end.value.playing && end.value.failures.length === 0 && seconds >= 7.5 && seconds < 11, {
      error: take.error ?? end.error, planned: take.value?.roundedSeconds, seconds, steps: `${end.value?.step}/${end.value?.stepCount}`, failures: end.value?.failures.slice(0, 3),
    });

    // Forty commands the game has to refuse: there is nobody of that name to watch.
    const nobody = '@e[type=cow,name=nobody_is_called_this_in_any_world,c=1]';
    const doomed = await call('camera.shoot', { follow: false, shots: Array.from({ length: 40 }, () => ({ kind: 'watch', target: nobody })) });
    const list = await finished(10_000);
    check('forty refusals are all accounted for', doomed.ok && list.ok && list.value.failures.length === 32 && list.value.dropped >= 8, {
      error: doomed.error ?? list.error, named: list.value?.failures.length, dropped: list.value?.dropped, example: list.value?.failures[0],
    });

    await call('camera.shoot', { follow: false, shots: [{ kind: 'move', pos: eye(0, 30, 10), facing: home, seconds: 10 }] });
    await sleep(1000);
    const stopped = await call('camera.stop');
    check('a take can be stopped part way', stopped.ok && stopped.value.stopped && stopped.value.tick < 100, stopped.value ?? stopped.error);

    const set = await call('camera.set', { shot: { kind: 'move', pos: { ...home, y: heights.max }, facing: home, seconds: 0 } });
    check('the camera goes to the top of the world', set.ok, { y: heights.max, answer: set.value?.commands ?? set.error });
  } finally {
    const reset = await call('camera.reset');
    log(`  camera.reset: ${reset.ok ? `${reset.value.commandCount} commands` : reset.error}`);
  }

  note('verdicts', verdicts);
  const failed = Object.keys(verdicts).filter((name) => !verdicts[name]);
  note('reading', failed.length === 0 ? 'Everything agreed with the game.' : `Disagreed on: ${failed.join('; ')}`);
}
