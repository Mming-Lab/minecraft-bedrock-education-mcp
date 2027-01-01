// The add-on's own script, run against a stand-in for the Script API.
//
//   node test/addon.test.mjs
//
// The add-on only ever ran inside the game, so nothing here noticed that `entities` and
// `container` answered in one line. A chat line past about 481 characters vanishes whole, so
// seven sheep or eight stacks in a chest came back as silence - reported as an add-on that is
// not loaded, which sends the reader to the wrong problem entirely.
//
// So the real main.js is loaded, its lines go through a chat that drops what the game drops,
// and the real bridge client and tools read what is left.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { BridgeClient } from '../dist/bridge/client.js';
import { toolsFor } from '../dist/tools/index.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${(error.stack ?? error.message).split('\n').slice(0, 4).join('\n       ')}`);
  }
}

/** 481 arrived and 487 did not. Counted in bytes, the stricter reading of that measurement. */
const CHAT_LIMIT = 481;

const game = { entities: [], slots: [], timers: [], refuse: false, successCount: 1, players: [], asker: undefined, height: { min: -64, max: 320 } };
const listeners = new Set();
const dropped = [];
let receive;

const player = {
  id: '1',
  typeId: 'minecraft:player',
  dimension: { id: 'minecraft:overworld' },
  runCommand(command) {
    if (!command.startsWith('tell @s ')) {
      if (game.refuse) throw new Error(`コマンドを実行できませんでした: ${command}`);
      // Measured in the game: a selector that matches nobody is not an exception.
      return { successCount: game.successCount };
    }
    // `tell` reads selectors in its message as well. `@s` comes out as a name, and one that
    // does not parse or matches nobody takes the whole line with it.
    const message = command.slice('tell @s '.length);
    if (/@[aeprs]\[/.test(message)) throw new Error('セレクターに合う対象がありません');
    const line = message.replace(/@[aeprs]\b/g, 'Kai_U');
    if (Buffer.byteLength(line) > CHAT_LIMIT) {
      dropped.push(line);
      return;
    }
    setTimeout(() => [...listeners].forEach((listener) => listener(line)), 1);
  },
};

game.players = [player];

const source = readFileSync(new URL('../addon/scripts/main.js', import.meta.url), 'utf8');
const body = source.replace(/^import \{ world, system \} from '@minecraft\/server';$/m, '');
assert.notEqual(body, source, 'the import line changed; this harness has to change with it');

new Function('world', 'system', body)(
  {
    getPlayers: () => game.players,
    getDimension: (id) => ({
      get heightRange() {
        if (game.height === null) throw new Error('not in this version');
        game.looked = id;
        return id === 'overworld' ? game.height : { min: 0, max: 128 };
      },
      getEntities: () => game.entities,
      getBlock: () => ({
        typeId: 'minecraft:chest',
        getComponent: () => ({ container: { size: game.slots.length, getItem: (slot) => game.slots[slot] } }),
      }),
    }),
  },
  {
    currentTick: 1,
    runTimeout: (fn) => game.timers.push(fn),
    clearRun: () => {},
    afterEvents: { scriptEventReceive: { subscribe: (fn) => (receive = fn) } },
  }
);

const bridge = new BridgeClient(
  {
    async send(commandLine) {
      const [, id, ...rest] = commandLine.split(' ');
      receive({ id, message: rest.join(' '), sourceEntity: game.asker });
    },
    onChat(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
  { firstLineMs: 300, quietMs: 200 }
);
const tools = new Map(toolsFor(bridge).map((tool) => [tool.name, tool]));
const center = { x: 0, y: 64, z: 0 };
const sheep = (i, nameTag = '') => ({
  typeId: 'minecraft:sheep',
  location: { x: -123.45 + i, y: 64, z: 210.3 },
  getComponent: () => ({ currentValue: 8 }),
  nameTag,
});

console.log('the add-on, through a chat that drops long lines');

await test('a hundred entities all arrive', async () => {
  game.entities = Array.from({ length: 130 }, (_, i) => sheep(i));
  const result = await tools.get('world.entities').handler({ center, limit: 100 });
  assert.equal(result.total, 130);
  assert.equal(result.returned, 100);
  assert.equal(result.entities.length, 100);
  assert.equal(result.entities[99].x, -24.5);
});

await test('nobody nearby is an empty list, not silence', async () => {
  game.entities = [];
  const result = await tools.get('world.entities').handler({ center });
  assert.deepEqual(result.entities, []);
});

await test('a full double chest arrives slot by slot', async () => {
  game.slots = Array.from({ length: 54 }, () => ({ typeId: 'minecraft:waxed_oxidized_cut_copper_stairs', amount: 64 }));
  const result = await tools.get('world.container').handler({ position: center });
  assert.equal(result.size, 54);
  assert.deepEqual(result.items.map((item) => item.slot), Array.from({ length: 54 }, (_, i) => i));
});

await test('a name tag too long for a line is shortened visibly, and the rest still arrive', async () => {
  game.entities = [sheep(0, 'ひつじ"'.repeat(200)), sheep(1, 'ポチ')];
  const { entities } = await tools.get('world.entities').handler({ center });
  assert.equal(entities.length, 2);
  assert.match(entities[0].name, /^ひつじ.*…$/);
  assert.equal(entities[1].name, 'ポチ');
});

await test('every refused camera command is named in camera.status', async () => {
  const entries = Array.from({ length: 40 }, (_, i) => [
    i,
    'camera @a set minecraft:free ease 7 linear pos 100 80 100 facing 120 70 120',
  ]);
  game.refuse = true;
  game.timers.length = 0;
  await bridge.request('camload', { take: 't1', of: 1, part: 0, entries });
  await bridge.request('camshoot', { take: 't1', shots: 40, totalTicks: 40 });
  while (game.timers.length > 0) game.timers.shift()();
  game.refuse = false;

  const status = await tools.get('camera.status').handler({});
  assert.equal(status.playing, false);
  assert.equal(status.failures.length, 32);
  assert.equal(status.dropped, 8);
  assert.match(status.failures[0].command, /^camera @a set/);
});

await test('a command that reached nobody is a failure too, selector and all', async () => {
  const command = 'camera @s target_entity @e[type=cow,name=nobody,c=1]';
  game.successCount = 0;
  game.timers.length = 0;
  await bridge.request('camload', { take: 't2', of: 1, part: 0, entries: [[0, command]] });
  await bridge.request('camshoot', { take: 't2', shots: 1, totalTicks: 1 });
  while (game.timers.length > 0) game.timers.shift()();
  game.successCount = 1;

  const status = await tools.get('camera.status').handler({});
  assert.deepEqual(status.failures.map((failure) => failure.command), [command]);
});

await test('a name tag that looks like a selector arrives as it was written', async () => {
  game.entities = [sheep(0, '@s'), sheep(1, '@e[type=cow]'), sheep(2, '@'.repeat(300))];
  const { entities } = await tools.get('world.entities').handler({ center });
  assert.deepEqual(entities.slice(0, 2).map((entity) => entity.name), ['@s', '@e[type=cow]']);
  assert.match(entities[2].name, /^@+…$/);
});

await test('an error that quotes a selector still arrives', async () => {
  const answer = await bridge.request('camshoot', { take: '@e[type=cow]'.repeat(40) });
  assert.match(JSON.stringify(answer), /for take @e\[type=cow\]@e/);
});

await test('bridge_status says how high this world really goes', async () => {
  // The game gives the height above the top block, 320 for a world whose last block is 319.
  const status = () => tools.get('world.bridge_status').handler({});
  assert.deepEqual((await status()).heights.overworld, { min: -64, max: 319 });
  game.height = { min: -512, max: 512 };
  assert.deepEqual((await status()).heights.overworld, { min: -512, max: 511 });
  game.height = null;
  assert.equal((await status()).heights.overworld, undefined);
  assert.equal((await status()).connected, true);
  game.height = { min: -64, max: 320 };
});

await test('reading above the world says so, rather than calling it an unloaded chunk', async () => {
  const high = { x: 0, y: 400, z: 0 };
  const outside = /400.*outside.*-64.*319/;
  await assert.rejects(tools.get('world.get_block').handler({ position: high }), outside);
  await assert.rejects(tools.get('world.container').handler({ position: high }), outside);
  await assert.rejects(tools.get('world.read_region').handler({ corner1: center, corner2: high }), outside);
});

await test('left to itself, a read looks where the one who asked is standing', async () => {
  const said = [];
  const teacher = {
    ...player,
    id: '2',
    dimension: { id: 'minecraft:nether' },
    runCommand: (command) => (said.push(command), player.runCommand(command)),
  };
  // Second in the list: the first player in the world is somebody else, in the overworld.
  game.players = [player, teacher];
  game.asker = teacher;
  game.entities = [];
  game.slots = [];
  const low = { x: 0, y: 70, z: 0 };
  const read = (name, args) => tools.get(name).handler(args);
  assert.equal((await read('world.get_block', { position: low })).dimension, 'nether');
  assert.equal((await read('world.container', { position: low })).dimension, 'nether');
  assert.equal((await read('world.entities', { center: low })).dimension, 'nether');
  assert.equal((await read('world.read_region', { corner1: low, corner2: low })).dimension, 'nether');
  assert.equal((await read('assess.composition', { corner1: low, corner2: low })).dimension, 'nether');
  assert.equal((await read('world.get_block', { position: low, dimension: 'the_end' })).dimension, 'the_end');
  assert.ok(said.length >= 6, 'the answers went to somebody else');
  game.players = [player];
  game.asker = undefined;
});

await test('none of it was lost to the line limit', () => {
  assert.deepEqual(dropped.map((line) => line.slice(0, 60)), []);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
