// Several copies of the server on one port, against a fake Minecraft over a real socket.
//
//   node test/shared.test.mjs
//
// The situation this exists for: an MCP host starts the same configured server twice (Claude
// Desktop on Windows does, on every cold start), or two hosts on one machine point at the
// same port. Only one process can hold the port. Before bridge/shared.ts the copy that lost
// answered every world call with "could not listen" while the game sat connected to a
// sibling nobody was talking to - and which copy a host talks to is not ours to choose.

import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeGame, sleep } from './fake-game.mjs';

import { BridgeTransportError, SharedBridgeTransport } from '../dist/bridge/index.js';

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

let serial = 0;
/** A relay name no real server will use, so a test can never join a live one. */
function relay() {
  const name = `mcbe-mcp-test-${process.pid}-${serial++}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
}

/** A port that was free a moment ago. Fixed ports are the point here, so 0 will not do. */
async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function copy(port, path, extra = {}) {
  return new SharedBridgeTransport({ port, disableEncryption: true, relayPath: path, retryMs: 100, ...extra });
}

async function until(predicate, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await sleep(20);
  }
}

await test('the second copy follows the first, and commands and chat cross the relay', async () => {
  const port = await freePort();
  const path = relay();
  const first = copy(port, path);
  await first.listening;
  const second = copy(port, path);
  await second.listening;

  assert.equal(first.role, 'leader');
  assert.equal(second.role, 'follower');
  // Not "blocked": a sibling holding the port is not a failure to report.
  assert.equal(second.listenFailure, null);

  const game = await FakeGame.connect(port);
  await first.whenConnected(2000);

  const heard = [];
  second.onChat((line) => heard.push(line));

  const outcome = await second.run('time set noon');
  assert.ok(game.commands.includes('time set noon'), 'the follower command reached the game');
  assert.equal(typeof outcome.statusCode, 'number');

  game.say('MCPB|ab12|{"ok":true}');
  await until(() => heard.length > 0);
  assert.deepEqual(heard, ['MCPB|ab12|{"ok":true}']);

  await game.close();
  await sleep(20);
  await second.close();
  await first.close();
});

await test('a follower asking before any game is connected hears how to connect', async () => {
  const port = await freePort();
  const path = relay();
  const first = copy(port, path);
  await first.listening;
  const second = copy(port, path);
  await second.listening;

  // The leader's own answer, passed through: the same sentence a single copy would give.
  await assert.rejects(second.run('time set noon'), (error) => {
    assert.ok(error instanceof BridgeTransportError);
    assert.match(error.message, new RegExp(`/connect localhost:${port}`));
    return true;
  });

  await second.close();
  await first.close();
});

await test('when the leader goes, a follower takes the port over', async () => {
  const port = await freePort();
  const path = relay();
  const first = copy(port, path);
  await first.listening;
  const second = copy(port, path);
  await second.listening;
  assert.equal(second.role, 'follower');

  await first.close();
  await until(() => second.role === 'leader');

  // And it is a real leader: the game can dial the same port and be commanded.
  const game = await FakeGame.connect(port);
  await second.whenConnected(2000);
  await second.run('say back');
  assert.ok(game.commands.includes('say back'));

  await game.close();
  await sleep(20);
  await second.close();
});

await test('copies started at the same moment settle on one leader', async () => {
  const port = await freePort();
  const path = relay();
  // The Claude Desktop case: same arguments, same instant.
  const copies = [copy(port, path), copy(port, path), copy(port, path)];
  await until(() => copies.every((c) => c.role === 'leader' || c.role === 'follower'), 5000);

  assert.equal(copies.filter((c) => c.role === 'leader').length, 1);
  assert.equal(copies.filter((c) => c.role === 'follower').length, 2);

  const game = await FakeGame.connect(port);
  await copies.find((c) => c.role === 'leader').whenConnected(2000);
  for (const [i, c] of copies.entries()) await c.run(`say from ${i}`);
  assert.deepEqual(
    game.commands.filter((line) => line.startsWith('say from')).sort(),
    ['say from 0', 'say from 1', 'say from 2']
  );

  await game.close();
  await sleep(20);
  for (const c of copies) await c.close();
});

await test('a port held by a stranger is reported, then taken once it is free', async () => {
  const port = await freePort();
  const stranger = createServer();
  await new Promise((resolve) => stranger.listen(port, resolve));

  const lone = copy(port, relay());
  await lone.listening;
  assert.equal(lone.role, 'blocked');
  assert.ok(lone.listenFailure instanceof Error);
  await assert.rejects(lone.run('time set noon'), (error) => {
    assert.match(error.message, /not another copy of this server/);
    return true;
  });

  // No restart needed: the retry picks the port up once the other program lets go.
  await new Promise((resolve) => stranger.close(resolve));
  await until(() => lone.role === 'leader');
  assert.equal(lone.listenFailure, null);

  await lone.close();
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
