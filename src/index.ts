#!/usr/bin/env node
/**
 * Entry point. Speaks MCP over stdio, and listens for Minecraft on a WebSocket.
 *
 * stdio keeps the dependency surface small: the SDK's HTTP transports live in separate
 * packages (`@modelcontextprotocol/express`, `hono`, `fastify`), so not using them means
 * express and its dependency chain never enter the install at all.
 *
 * Nothing is written to stdout except protocol traffic — stdout *is* the transport. The
 * banner below therefore goes to stderr, where the editor or terminal running this will show
 * it. It matters that it is shown: the server cannot dial the game, the game has to dial the
 * server, and until someone types `/connect` in the chat every world tool has nothing to talk
 * to. A teacher who starts this and sees nothing has no way to know what is missing.
 *
 * There is one socket for the process even though `serveStdio` builds a server per client,
 * because there is one port and one game - and, across processes, one socket per port: see
 * bridge/shared.ts.
 */

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { BridgeClient, SharedBridgeTransport, DEFAULT_PORT } from './bridge/index.js';
import { createServer } from './server.js';

interface Options {
  port: number;
  host?: string;
  disableEncryption: boolean;
}

/**
 * Reads the handful of settings that have to match the machine.
 *
 * Both flags and environment variables, because an MCP client's config file makes one of the
 * two awkward depending on which client it is - `args` in some, `env` in others.
 */
function readOptions(argv: readonly string[]): Options {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
    } else {
      const next = argv[i + 1];
      // A bare flag is `true`, so `--no-encryption` needs no argument.
      flags.set(arg.slice(2), next !== undefined && !next.startsWith('--') ? next : 'true');
    }
  }

  const port = Number(flags.get('port') ?? process.env['MINECRAFT_MCP_PORT'] ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port must be a port number, not ${JSON.stringify(String(port))}`);
  }

  const host = flags.get('host') ?? process.env['MINECRAFT_MCP_HOST'];
  const disableEncryption =
    (flags.get('no-encryption') ?? process.env['MINECRAFT_MCP_NO_ENCRYPTION'] ?? 'false') !== 'false';

  return { port, disableEncryption, ...(host === undefined ? {} : { host }) };
}

const options = readOptions(process.argv.slice(2));
// Shared rather than owned: an MCP host may start this server more than once with the same
// arguments (Claude Desktop on Windows does, on every cold start), and other hosts on the same
// machine may be pointed at the same port. The first copy holds the port; the rest relay to it,
// so the game still sees one connection. See bridge/shared.ts.
const transport = new SharedBridgeTransport({
  ...options,
  log: (line) => process.stderr.write(`${line}\n`),
});
const bridge = new BridgeClient(transport);

void transport.listening.then(() => {
  if (transport.role === 'blocked' || options.disableEncryption) return;
  // The failure this avoids is silent on both sides: the game accepts the /connect and then
  // never becomes a command target, which looks exactly like a /connect nobody typed.
  process.stderr.write(
    `Encryption is on. If the game is set to refuse it, /connect will appear to work and\n` +
      `nothing will answer — restart with --no-encryption.\n`
  );
});

// The same socket, in both of its roles: the bridge fires `scriptevent` and listens for the
// add-on's chat, while building runs `/fill` and reads the game's reply.
serveStdio(() => createServer({ bridge, runner: transport }));
