/**
 * One game connection per port, however many copies of this server are running.
 *
 * An MCP host may start the same configured server more than once. Claude Desktop on Windows
 * does it on every cold start (two identical processes, same arguments, same second), and a
 * classroom PC can easily have Claude Desktop, Cherry Studio and Claude Code all pointed at
 * this server at once. Every other kind of MCP server shrugs that off. This one cannot: the
 * game dials a fixed port, only one process can hold it, and which of the copies the host
 * then routes tool calls to is not something either side gets to choose. Before this file the
 * copy that lost the race answered every world call with "could not listen", while the game
 * sat connected to a sibling nobody was talking to.
 *
 * So the copies share. The first to bind the port is the *leader*: it owns the game's
 * WebSocket exactly as {@link SocketBridgeTransport} always did, and also opens a small local
 * relay (a named pipe on Windows, a Unix socket elsewhere) named after the port. A copy that
 * finds the port taken tries that relay and, if it answers, becomes a *follower*: its
 * commands go to the leader, which runs them, and the game's chat comes back to it. The game
 * sees one connection on one port, and `/connect localhost:<port>` stays the only thing a
 * teacher ever types.
 *
 * Different ports stay independent, deliberately - running two games side by side on two
 * ports is how this was meant to be used, and still works.
 *
 * When the leader goes away its followers race for the port again; one wins and the rest
 * follow it. The game's own connection went with the old leader and has to be made again -
 * nothing on this side can dial the game.
 *
 * A port held by something that is not one of us (no relay answers) is retried on a timer,
 * so the server recovers by itself once that program lets go, rather than needing a restart.
 */

import { createServer, connect, type Server as NetServer, type Socket } from 'node:net';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BridgeTransport, CommandOutcome, CommandRunner } from './client.js';
import { BridgeTransportError, DEFAULT_PORT, SocketBridgeTransport, type SocketBridgeOptions } from './transport.js';

/** Where the leader for `port` listens for its followers. One name per port, per machine. */
export function relayPath(port: number): string {
  const name = `minecraft-bedrock-education-mcp-${port}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
}

export type SharedRole = 'starting' | 'leader' | 'follower' | 'blocked';

export interface SharedBridgeOptions extends SocketBridgeOptions {
  /** How long to wait before trying again while the port is held by someone else. */
  readonly retryMs?: number;
  /** Overrides {@link relayPath}. Tests use it so they cannot meet a real server. */
  readonly relayPath?: string;
  /** Told about every change of role as well, for the banner on stderr. Never stdout. */
  readonly log?: (line: string) => void;
}

/** One line of the relay. Newline-delimited JSON, because the payloads are small and few. */
type RelayMessage =
  | { readonly id: number; readonly run: string }
  | { readonly id: number; readonly ok: CommandOutcome }
  | { readonly id: number; readonly error: string }
  | { readonly chat: string };

interface Pending {
  resolve(outcome: CommandOutcome): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Splits a stream into lines and hands each parsed message on. Garbage is dropped. */
function onLines(socket: Socket, handle: (message: RelayMessage) => void): void {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim() === '') continue;
      try {
        handle(JSON.parse(line) as RelayMessage);
      } catch {
        // Not ours, or cut short. Either way there is nothing to answer.
      }
    }
  });
}

function write(socket: Socket, message: RelayMessage): void {
  if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(message)}\n`);
}

/**
 * A {@link BridgeTransport} and {@link CommandRunner} that is either the game's connection or a
 * relay to whichever sibling has it. Callers cannot tell which, and should not need to.
 */
export class SharedBridgeTransport implements BridgeTransport, CommandRunner {
  private readonly options: SharedBridgeOptions;
  private readonly path: string;
  private readonly retryMs: number;
  private readonly commandTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly listeners = new Set<(message: string) => void>();
  private readonly pending = new Map<number, Pending>();
  private readonly followers = new Set<Socket>();

  private currentRole: SharedRole = 'starting';
  private leader: SocketBridgeTransport | null = null;
  private relay: NetServer | null = null;
  private upstream: Socket | null = null;
  private blockedBy: Error | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt: Promise<void>;
  private nextId = 1;
  private closed = false;

  /** Resolves once the first attempt has settled - as leader, follower, or blocked. */
  readonly listening: Promise<void>;

  constructor(options: SharedBridgeOptions = {}) {
    this.options = options;
    this.path = options.relayPath ?? relayPath(options.port ?? DEFAULT_PORT);
    this.retryMs = options.retryMs ?? 1000;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
    this.log = options.log ?? (() => {});
    this.attempt = this.settle();
    this.listening = this.attempt;
  }

  get role(): SharedRole {
    return this.currentRole;
  }

  /** The port the game should dial. The leader's real one, which differs only when asked for 0. */
  get port(): number {
    return this.leader?.port ?? this.options.port ?? DEFAULT_PORT;
  }

  /** Why nothing can reach the game right now, when the port is held by a stranger. */
  get listenFailure(): Error | null {
    return this.currentRole === 'blocked' ? this.blockedBy : null;
  }

  /** Whether this process holds the game's connection and a world is on it. Followers do not know. */
  get connected(): boolean {
    return this.leader?.connected ?? false;
  }

  /** Waits for a game, as {@link SocketBridgeTransport.whenConnected}. Only meaningful on the leader. */
  async whenConnected(timeoutMs?: number): Promise<void> {
    await this.attempt;
    if (this.leader === null) {
      throw new BridgeTransportError(`this process does not hold port ${this.port}; its ${this.currentRole} role cannot wait for the game`);
    }
    await this.leader.whenConnected(timeoutMs);
  }

  // ---------------------------------------------------------------- becoming something

  /** Leader if the port is free, follower if a sibling has it, blocked otherwise. */
  private async settle(): Promise<void> {
    if (this.closed) return;
    this.currentRole = 'starting';

    const candidate = new SocketBridgeTransport(this.options);
    await candidate.listening;
    if (this.closed) {
      await candidate.close().catch(() => {});
      return;
    }

    if (candidate.listenFailure === null) {
      await this.lead(candidate);
      return;
    }

    const failure = candidate.listenFailure;
    await candidate.close().catch(() => {});

    if (await this.follow()) return;

    this.currentRole = 'blocked';
    if (this.blockedBy === null) {
      this.log(
        `Could not listen on port ${this.port}: ${failure.message}\n` +
          `Another program is using it. Will keep trying; building tools still work meanwhile.`
      );
    }
    this.blockedBy = failure;
    this.scheduleRetry(this.retryMs);
  }

  private async lead(transport: SocketBridgeTransport): Promise<void> {
    this.leader = transport;
    this.blockedBy = null;
    transport.onChat((message) => {
      this.emit(message);
      for (const follower of this.followers) write(follower, { chat: message });
    });

    // The port is ours, so no other leader can own this name: anything left behind is a
    // socket file from a process that died without cleaning up. (Named pipes vanish with
    // their owner, so this only ever matters off Windows.)
    if (process.platform !== 'win32' && existsSync(this.path)) {
      try {
        unlinkSync(this.path);
      } catch {
        // Then listen below fails, which is reported, and this process still serves itself.
      }
    }

    const relay = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve) => {
      relay.once('listening', () => resolve());
      relay.once('error', (error) => {
        // Not fatal: this process still has the game. Siblings will keep reporting the port
        // as taken, which is true, and the message says so.
        this.log(`Holding port ${transport.port}, but other copies cannot share it: ${error.message}`);
        resolve();
      });
      relay.listen(this.path);
    });
    relay.on('error', () => {});
    this.relay = relay;
    this.currentRole = 'leader';

    this.log(
      `Minecraft bridge listening on port ${transport.port}.\n` +
        `In the game, open the chat and run:  /connect localhost:${transport.port}`
    );
  }

  /** A follower arriving at the leader. */
  private accept(socket: Socket): void {
    socket.on('error', () => {});
    this.followers.add(socket);
    socket.on('close', () => this.followers.delete(socket));
    onLines(socket, (message) => {
      if (!('run' in message) || this.leader === null) return;
      const { id, run } = message;
      this.leader.run(run).then(
        (outcome) => write(socket, { id, ok: outcome }),
        (error: unknown) => write(socket, { id, error: error instanceof Error ? error.message : String(error) })
      );
    });
  }

  /** Tries the relay. True if a leader answered and this process now follows it. */
  private follow(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const socket = connect(this.path);
      let settled = false;
      socket.once('connect', () => {
        settled = true;
        this.upstream = socket;
        this.blockedBy = null;
        this.currentRole = 'follower';
        this.log(
          `Port ${this.port} is held by another copy of this server; sharing its connection.\n` +
            `In the game, open the chat and run:  /connect localhost:${this.port}`
        );
        resolve(true);
      });
      socket.once('error', () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      });
      socket.on('close', () => {
        if (this.upstream !== socket) return;
        this.upstream = null;
        this.abandon(`the copy of this server holding port ${this.port} went away. Taking over; run /connect localhost:${this.port} again in the game.`);
        if (!this.closed) {
          this.currentRole = 'starting';
          // A little jitter so a room full of followers does not all hit the port together.
          // Losing that race is harmless - the loser follows the winner - just noisier.
          this.scheduleRetry(50 + Math.floor(Math.random() * 200));
        }
      });
      onLines(socket, (message) => {
        if ('chat' in message) {
          this.emit(message.chat);
          return;
        }
        const waiting = this.pending.get(message.id);
        if (waiting === undefined) return;
        this.pending.delete(message.id);
        clearTimeout(waiting.timer);
        if ('ok' in message) waiting.resolve(message.ok);
        else if ('error' in message) waiting.reject(new BridgeTransportError(message.error));
      });
    });
  }

  private scheduleRetry(delayMs: number): void {
    if (this.closed || this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.attempt = this.settle();
    }, delayMs);
    // A retry alone must not keep the process alive after its host has hung up on stdio.
    this.retryTimer.unref();
  }

  /** Fails everything still waiting on a relay that is gone. */
  private abandon(reason: string): void {
    for (const [id, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.reject(new BridgeTransportError(reason));
      this.pending.delete(id);
    }
  }

  private emit(message: string): void {
    for (const listener of [...this.listeners]) listener(message);
  }

  // ---------------------------------------------------------------- the transport itself

  async send(commandLine: string): Promise<void> {
    await this.run(commandLine);
  }

  async run(commandLine: string): Promise<CommandOutcome> {
    if (this.currentRole === 'starting') await this.attempt;

    if (this.leader !== null) return this.leader.run(commandLine);

    const upstream = this.upstream;
    if (upstream !== null) {
      const id = this.nextId++;
      return new Promise<CommandOutcome>((resolve, reject) => {
        // The leader applies its own command timeout and answers with the error, so this one
        // only fires if the leader itself has stopped answering.
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new BridgeTransportError(`the copy of this server holding port ${this.port} did not answer`));
        }, this.commandTimeoutMs + 5_000);
        this.pending.set(id, { resolve, reject, timer });
        write(upstream, { id, run: commandLine });
      });
    }

    throw new BridgeTransportError(
      this.blockedBy !== null
        ? `the bridge could not listen on port ${this.port}: ${this.blockedBy.message}. ` +
          `Another program is using it, and it is not another copy of this server. ` +
          `Close that program (this server retries by itself), or start this one with a different --port ` +
          `and use that port in /connect. Building tools are unaffected.`
        : `the bridge is still starting on port ${this.port}; try again in a moment.`
    );
  }

  onChat(listener: (message: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.abandon('the bridge was closed');
    this.listeners.clear();

    const upstream = this.upstream;
    this.upstream = null;
    upstream?.destroy();

    for (const follower of this.followers) follower.destroy();
    this.followers.clear();
    const relay = this.relay;
    this.relay = null;
    if (relay !== null) await new Promise<void>((resolve) => relay.close(() => resolve()));

    const leader = this.leader;
    this.leader = null;
    if (leader !== null) await leader.close();
  }
}
