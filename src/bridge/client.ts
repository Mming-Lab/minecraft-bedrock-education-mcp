/**
 * Matching replies to requests, over a channel that has neither.
 *
 * Chat is a broadcast: every line the add-on says arrives the same way, mixed in with
 * whatever the players are typing, in whatever order the game gets round to. There is no
 * request id in the transport and no framing - the correlation is entirely in the payload,
 * which is why every line carries the id it belongs to.
 *
 * The transport is injected rather than built here. The socket is socket-be's job, and
 * keeping it out means this - the part with the timeouts and the partial answers, where the
 * interesting mistakes live - can be tested without a game, a socket, or a machine that has
 * ever had Minecraft installed.
 */

import {
  assemble,
  BridgeProtocolError,
  encodeRequest,
  parseLine,
  promisedParts,
  type Assembled,
  type BridgeLine,
} from './protocol.js';
import type { UndoHistory } from '../undo/history.js';

/** What the client needs of the world: send a command, and hear what is said. */
export interface BridgeTransport {
  /** Sends a command line. Resolving means it left, not that it was answered. */
  send(commandLine: string): Promise<void>;
  /** Registers a listener for chat. Returns a function that removes it. */
  onChat(listener: (message: string) => void): () => void;
}

/** What Bedrock says back about a command. */
export interface CommandOutcome {
  readonly commandLine: string;
  /**
   * Bedrock's own code, passed through unjudged.
   *
   * Negative does not mean refused. `0 blocks filled` is negative and describes a fill that
   * ran; `that block cannot be placed` is negative and means it was already there. Deciding
   * which is which cannot be done from here, and reading the message instead is worse - the
   * game answers in the client's language.
   */
  readonly statusCode: number;
  readonly statusMessage: string;
  /**
   * The rest of what the game sent back.
   *
   * Most commands answer with nothing but a code and a message, but some carry the actual
   * answer in a field of their own - `querytarget` puts a JSON array in `details`, and it is
   * the only route to where anybody is standing. Dropping everything but the two common
   * fields threw that away.
   *
   * Left as the raw record rather than typed per command: what a command returns is the
   * game's business, and a caller that wants `details` knows it asked for `querytarget`.
   */
  readonly data: Readonly<Record<string, unknown>>;
}

/**
 * Running a command and hearing the answer.
 *
 * Separate from {@link BridgeTransport} because the two have different needs of the same
 * socket: the bridge fires a `scriptevent` and listens for chat, while placing blocks wants
 * what the game said about each `/fill`. A transport may implement both, and the parts that
 * use them are tested against neither.
 */
export interface CommandRunner {
  run(commandLine: string): Promise<CommandOutcome>;
  /**
   * The lowest and highest block of a dimension, or null if nobody can say. With no dimension
   * to go by, of the widest one.
   *
   * Optional because only the add-on knows, and building is meant to work without one.
   */
  heightLimits?(dimension: string | null): Promise<{ readonly min: number; readonly max: number } | null>;
  /** The dimension commands land in, which is the player's. Null when it could not be read. */
  dimension?(): Promise<string | null>;
  /** Where builds are remembered, when they are. */
  readonly undo?: UndoHistory;
}

export interface BridgeOptions {
  /**
   * How long to wait for the first line of an answer.
   *
   * A single block measured 171ms at the median and 235 at the slowest over ten samples, so
   * two seconds is generous for a point query. It is the *first* line that this bounds -
   * a long answer gets {@link quietMs} after each line instead.
   */
  readonly firstLineMs?: number;
  /**
   * How long to wait after a line before deciding the rest of an answer is not coming.
   *
   * Only an answer that stops short waits this out; a complete one is returned at once.
   *
   * A 4096-block read arrived as 172 lines in 3.7 seconds, so lines come far faster than
   * this; the gap only has to outlast a stall, not the whole answer.
   */
  readonly quietMs?: number;
  /** Supplied by the caller in tests so that timing is not real. */
  readonly now?: () => number;
}

export class BridgeTimeoutError extends Error {
  constructor(
    public readonly id: string,
    public readonly action: string,
    public readonly linesSoFar: number,
    message: string
  ) {
    super(message);
    this.name = 'BridgeTimeoutError';
  }
}

let counter = 0;

/**
 * A short, unique-enough id.
 *
 * Every line of a reply repeats it, so a long id costs blocks. Randomness matters less than
 * uniqueness within the handful of requests in flight, but it is not sequential either: a
 * player can type anything into chat, and guessing a live id should take more than counting.
 */
function nextId(): string {
  counter = (counter + 1) % 1296;
  const seq = counter.toString(36).padStart(2, '0');
  const salt = Math.floor(Math.random() * 1296).toString(36).padStart(2, '0');
  return `${salt}${seq}`;
}

export class BridgeClient {
  private readonly firstLineMs: number;
  private readonly quietMs: number;

  constructor(
    private readonly transport: BridgeTransport,
    options: BridgeOptions = {}
  ) {
    this.firstLineMs = options.firstLineMs ?? 4000;
    this.quietMs = options.quietMs ?? 1500;
  }

  /**
   * Sends a request and collects every line of its answer.
   *
   * Resolves with the assembled answer, or rejects - a timeout and a partial answer are
   * different failures and the caller may want to retry one and not the other, so they are
   * distinct error types rather than one `null`.
   */
  async request(action: string, args: Record<string, unknown> = {}): Promise<Assembled> {
    const id = nextId();
    const lines: BridgeLine[] = [];
    const arrived = new Set<number>();
    let expected: number | null = null;

    let settle: (() => void) | null = null;
    let failure: Error | null = null;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });

    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    const stopWaiting = () => {
      if (quietTimer !== null) clearTimeout(quietTimer);
      settle?.();
    };

    const unlisten = this.transport.onChat((message) => {
      let line: BridgeLine | null;
      try {
        line = parseLine(message);
      } catch (error) {
        // Malformed JSON for *our* id is a real failure; for anyone else's it is noise.
        if (message.includes(`|${id}`)) {
          failure = error as Error;
          stopWaiting();
        }
        return;
      }
      if (line === null || line.id !== id) return;

      lines.push(line);
      if (line.part === null) expected = promisedParts(line.payload);
      else arrived.add(line.part);

      // The header says how many parts there are, so a whole answer is known to be whole the
      // moment its last line lands. Waiting out the quiet period regardless put 1.5 seconds on
      // every read, against a median of 171ms for the read itself.
      if (expected !== null && arrived.size >= expected) {
        stopWaiting();
        return;
      }

      // Still short. Each line resets the clock: an answer arrives as a burst, so the gap
      // between lines is a far better sign that the rest is lost than any fixed total.
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = setTimeout(stopWaiting, this.quietMs);
    });

    const firstLineTimer = setTimeout(() => {
      if (lines.length === 0) {
        failure = new BridgeTimeoutError(
          id,
          action,
          0,
          `no reply to ${action} within ${this.firstLineMs}ms. The add-on may not be loaded, or the world may need reloading after the pack changed.`
        );
        stopWaiting();
      }
    }, this.firstLineMs);

    try {
      await this.transport.send(encodeRequest({ action, id, args }));
      await done;
    } finally {
      clearTimeout(firstLineTimer);
      if (quietTimer !== null) clearTimeout(quietTimer);
      unlisten();
    }

    if (failure !== null) throw failure;

    try {
      return assemble(lines);
    } catch (error) {
      if (error instanceof BridgeProtocolError) {
        // Say how much did arrive. "Incomplete" with no number leaves the caller unable to
        // tell a near miss from a total loss, and those want different responses.
        throw new BridgeProtocolError(`${action} (${id}): ${error.message}; ${lines.length} lines arrived`);
      }
      throw error;
    }
  }
}
