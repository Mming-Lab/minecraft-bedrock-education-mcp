#!/usr/bin/env node
/**
 * What the Claude Code plugin runs in place of `dist/index.js`.
 *
 * A plugin installed from a marketplace is a copy of this repository's files, and `dist/` is
 * not one of them - it is build output and is ignored. So the first start has to build it:
 * install every dependency (TypeScript is a dev dependency, and socket-be comes from git,
 * which the plugin loader's own dependency install does not provide), compile, then hand
 * over to the server exactly as `node dist/index.js` would have started.
 *
 * Two things here are not optional:
 *
 * - **Nothing but the server writes to stdout.** stdout is the MCP transport. npm and tsc
 *   print progress there, and a single line of it before the server starts is a protocol
 *   error the client reports as a server that would not start. Their output goes to stderr.
 *
 * - **Only one copy builds.** The plugin's SessionStart hook runs this with `--prepare` at
 *   the same moment the client spawns the server, and Claude Desktop may spawn the server
 *   twice. Two `npm ci` in one directory delete each other's node_modules. A lock directory
 *   (mkdir is atomic) decides who builds; the rest wait for it.
 *
 * No dependencies of its own, so it can run before anything is installed.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const LOCK = join(ROOT, '.plugin-build.lock');

/** A build that has been running this long is taken to have died with its process. */
const STALE_LOCK_MS = 10 * 60 * 1000;

function log(line) {
  process.stderr.write(`[minecraft-mcp] ${line}\n`);
}

function run(args) {
  // A shell on Windows because npm is npm.cmd there, and spawning a .cmd without one fails.
  const result = spawnSync('npm', args, {
    cwd: ROOT,
    stdio: ['ignore', process.stderr, process.stderr],
    shell: process.platform === 'win32',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} exited with ${result.status}`);
}

function takeLock() {
  try {
    mkdirSync(LOCK);
    return true;
  } catch {
    try {
      if (Date.now() - statSync(LOCK).mtimeMs > STALE_LOCK_MS) {
        rmSync(LOCK, { recursive: true, force: true });
        mkdirSync(LOCK);
        return true;
      }
    } catch {
      // Someone else removed or retook it between the two calls. Wait like everyone else.
    }
    return false;
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ensureBuilt() {
  if (existsSync(ENTRY)) return;

  if (!takeLock()) {
    log('another copy is building the server; waiting for it.');
    while (existsSync(LOCK) && !existsSync(ENTRY)) sleep(500);
    if (existsSync(ENTRY)) return;
    // The other copy gave up. Try once ourselves rather than starting nothing.
    if (!takeLock()) throw new Error('the server is not built and the build lock is held');
  }

  try {
    if (existsSync(ENTRY)) return;
    log('first start: installing dependencies and building the server. This takes a minute.');
    run(['ci', '--include=dev', '--no-audit', '--no-fund']);
    run(['run', 'build']);
    if (!existsSync(ENTRY)) throw new Error('the build finished but dist/index.js is missing');
    log('built.');
  } finally {
    rmSync(LOCK, { recursive: true, force: true });
  }
}

const prepareOnly = process.argv.includes('--prepare');

try {
  ensureBuilt();
} catch (error) {
  log(`could not build the server: ${error instanceof Error ? error.message : String(error)}`);
  log(`build it by hand with "npm ci && npm run build" in ${ROOT}, then reconnect with /mcp.`);
  process.exit(1);
}

if (!prepareOnly) {
  // The server reads its flags from process.argv, which already holds ours. Importing rather
  // than spawning keeps it one process, so the client's stdio is the server's stdio.
  await import(pathToFileURL(ENTRY).href);
}
