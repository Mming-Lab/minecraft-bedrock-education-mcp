/**
 * What stood somewhere before it was built over, kept so that a build can be taken back.
 *
 * Remembered by the game, not here: `/structure save ... memory` keeps blocks with their states
 * and what is inside them, which no read this server has can do, and needs no add-on. A 64-cube
 * saves in about 93 ms and comes back in 345. What is kept here is only which name goes where.
 *
 * ## One piece per chunk
 *
 * A command that touches a single unloaded chunk is refused whole, so an area is saved in
 * pieces that never cross a chunk border, each drawn tight around the blocks that will change.
 * Loading a piece puts back everything inside it, including what someone placed there since -
 * which is why the pieces are tight, and why the tool has to say so.
 *
 * ## The marker
 *
 * Memory structures are gone once the world closes, and a missing structure is refused with the
 * same code as an unloaded chunk. So one structure is saved at the player's feet, where it
 * always can be: if that one has gone, they all have. Deleting it is the only question about a
 * name that does not change the world.
 */

import { randomBytes } from 'node:crypto';
import type { CommandOutcome, CommandRunner } from '../bridge/index.js';
import { runAll } from '../execute/run-all.js';
import type { Position } from '../geometry/index.js';

/** How many builds can be taken back. */
export const MAX_UNDO = 20;

/** The widest build that is remembered, in pieces. */
export const MAX_PIECES = 256;

/** A box inside one chunk. */
export interface Piece {
  readonly min: Position;
  readonly max: Position;
}

export interface UndoAvailability {
  readonly available: boolean;
  /** Why not, or null. */
  readonly reason: string | null;
}

export interface Undone {
  readonly tool: string;
  readonly blockCount: number;
  /** The box around everything the build covered. */
  readonly bounds: Piece;
  readonly dimension: string;
  readonly complete: boolean;
  readonly piecesRestored: number;
  readonly piecesFailed: number;
  readonly remaining: number;
  readonly advice: string | null;
}

interface Entry {
  readonly tool: string;
  readonly blockCount: number;
  readonly bounds: Piece;
  readonly dimension: string | null;
  /** Saved and not yet put back. */
  pieces: { readonly name: string; readonly at: Position }[];
  /** Why some or all of it was never saved, or null. */
  readonly shortfall: string | null;
}

/** The chunk pieces that hold these positions. */
export function piecesAround(groups: readonly { readonly positions: readonly Position[] }[]): Piece[] {
  const pieces = new Map<string, { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } }>();
  for (const { positions } of groups) {
    for (const { x, y, z } of positions) {
      const key = `${x >> 4},${z >> 4}`;
      const piece = pieces.get(key);
      if (piece === undefined) {
        pieces.set(key, { min: { x, y, z }, max: { x, y, z } });
        continue;
      }
      const { min, max } = piece;
      if (x < min.x) min.x = x;
      if (y < min.y) min.y = y;
      if (z < min.z) min.z = z;
      if (x > max.x) max.x = x;
      if (y > max.y) max.y = y;
      if (z > max.z) max.z = z;
    }
  }
  return [...pieces.values()];
}

/** The chunk pieces a whole box falls into. */
export function piecesOfBox({ min, max }: Piece): Piece[] {
  const pieces: Piece[] = [];
  for (let cx = min.x >> 4; cx <= max.x >> 4; cx++) {
    for (let cz = min.z >> 4; cz <= max.z >> 4; cz++) {
      pieces.push({
        min: { x: Math.max(min.x, cx * 16), y: min.y, z: Math.max(min.z, cz * 16) },
        max: { x: Math.min(max.x, cx * 16 + 15), y: max.y, z: Math.min(max.z, cz * 16 + 15) },
      });
    }
  }
  return pieces;
}

/** The box around all of them. */
function around(pieces: readonly Piece[]): Piece {
  const min = { ...pieces[0]!.min };
  const max = { ...pieces[0]!.max };
  for (const piece of pieces) {
    for (const axis of ['x', 'y', 'z'] as const) {
      min[axis] = Math.min(min[axis], piece.min[axis]);
      max[axis] = Math.max(max[axis], piece.max[axis]);
    }
  }
  return { min, max };
}

const worked = (result: CommandOutcome | Error): boolean => !(result instanceof Error) && result.statusCode >= 0;

export class UndoHistory {
  /** Oldest first. */
  private entries: Entry[] = [];
  private nextId = 0;
  /** Whether the marker is known to have been saved, so that its absence means something. */
  private marked = false;
  private last: Promise<unknown> = Promise.resolve();
  /** Different for every process, because several can share one game. */
  private readonly prefix = `mcpundo:${randomBytes(4).toString('hex')}`;

  constructor(
    private readonly runner: CommandRunner,
    private readonly currentDimension: () => Promise<string | null>
  ) {}

  /**
   * One build or undo at a time.
   *
   * Two builds overlapping in time could each save a place the other was halfway through
   * changing, and neither would then be able to put it back.
   */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.last.then(work);
    this.last = turn.catch(() => undefined);
    return turn;
  }

  /** Saves what is there, then runs `place`. Never stops a build for want of an undo. */
  async around<T>(
    build: { tool: string; blockCount: number; dimension: string | null; pieces: readonly Piece[] },
    place: () => Promise<T>
  ): Promise<{ value: T; undo: UndoAvailability }> {
    const { pieces, shortfall } = await this.save(build.dimension, build.pieces);
    let value: T;
    try {
      value = await place();
    } catch (error) {
      // Nothing was built, so there is nothing to take back.
      await this.discard(pieces);
      throw error;
    }

    const { tool, blockCount, dimension } = build;
    this.entries.push({ tool, blockCount, bounds: around(build.pieces), dimension, pieces, shortfall });
    if (this.entries.length > MAX_UNDO) await this.discard(this.entries.shift()!.pieces);
    return { value, undo: { available: shortfall === null, reason: shortfall } };
  }

  private async save(
    dimension: string | null,
    pieces: readonly Piece[]
  ): Promise<Pick<Entry, 'pieces' | 'shortfall'>> {
    if (dimension === null) {
      return { pieces: [], shortfall: 'which dimension this went into could not be read, so what was there was not saved.' };
    }
    if (pieces.length > MAX_PIECES) {
      return {
        pieces: [],
        shortfall: `it spreads over ${pieces.length} chunks and at most ${MAX_PIECES} are saved, so what was there was not.`,
      };
    }

    const id = this.nextId++;
    const named = pieces.map(({ min, max }, index) => ({
      name: `${this.prefix}_${id}_${index}`,
      at: min,
      command: `${min.x} ${min.y} ${min.z} ${max.x} ${max.y} ${max.z} false memory`,
    }));
    const [results] = await Promise.all([
      runAll(this.runner, named.map(({ name, command }) => `structure save ${name} ${command}`)),
      this.worldWasReopened().then((reopened) => {
        if (reopened) this.entries = [];
      }),
    ]);

    const saved = named.filter((_, index) => worked(results[index]!)).map(({ name, at }) => ({ name, at }));
    const missed = named.length - saved.length;
    return {
      pieces: saved,
      shortfall:
        missed === 0
          ? null
          : `${missed} of ${named.length} chunks could not be saved first, usually because they are not loaded. ` +
            'build.undo cannot put those back.',
    };
  }

  /** Whether the world has been closed since the marker was saved. Leaves a marker behind. */
  private async worldWasReopened(): Promise<boolean> {
    const name = `${this.prefix}_marker`;
    let gone = false;
    if (this.marked) {
      const [deleted] = await runAll(this.runner, [`structure delete ${name}`]);
      // A command that never left says nothing about the world.
      if (deleted instanceof Error) return false;
      gone = !worked(deleted!);
    }
    const [saved] = await runAll(this.runner, [`structure save ${name} ~ ~ ~ ~ ~ ~ false memory`]);
    this.marked = worked(saved!);
    return gone;
  }

  private async discard(pieces: Entry['pieces']): Promise<void> {
    await runAll(this.runner, pieces.map(({ name }) => `structure delete ${name}`));
  }

  /** Puts back what the latest build replaced. */
  undo(): Promise<Undone> {
    return this.exclusive(async () => {
      const entry = this.entries.at(-1);
      if (entry === undefined) {
        throw new Error(
          'there is nothing to undo. Only builds made since this server started and since the world was opened are kept, ' +
            `the latest ${MAX_UNDO} of them, and world.run_command is never one of them.`
        );
      }

      if (entry.pieces.length === 0 || entry.dimension === null) {
        this.entries.pop();
        throw new Error(
          `the latest build, ${entry.tool} with ${entry.blockCount} blocks, cannot be undone: ${entry.shortfall ?? 'nothing was saved.'} ` +
            'Nothing was changed. It has been taken off the list, so calling build.undo again would undo the build before it.'
        );
      }

      const here = await this.currentDimension();
      if (here !== entry.dimension) {
        throw new Error(
          `the latest build is in the ${entry.dimension} and the player is in ${here === null ? 'a dimension that could not be read' : `the ${here}`}. ` +
            'Nothing was changed. Go back there and call build.undo again.'
        );
      }

      const asked = entry.pieces;
      const results = await runAll(
        this.runner,
        asked.map(({ name, at }) => `structure load ${name} ${at.x} ${at.y} ${at.z}`)
      );
      const restored = asked.filter((_, index) => worked(results[index]!));
      const failed = asked.filter((_, index) => !worked(results[index]!));

      if (restored.length === 0) {
        const unsent = results.find((result): result is Error => result instanceof Error);
        if (unsent) throw unsent;
        if (await this.worldWasReopened()) {
          this.entries = [];
          throw new Error(
            'the world has been closed since that was built, and what was there before is only kept while it is open. Nothing was changed, and nothing earlier can be undone either.'
          );
        }
        throw new Error(
          'the game refused to put any of it back, which usually means the place is not loaded. ' +
            'Nothing was changed. Go near it, or load it with world.load_area, and call build.undo again.'
        );
      }

      await this.discard(restored);
      entry.pieces = failed;
      if (failed.length === 0) this.entries.pop();

      const advice: string[] = [];
      if (failed.length > 0) {
        advice.push(
          `${failed.length} of ${asked.length} chunks could not be put back, usually because they are not loaded. Go near them and call build.undo again to finish.`
        );
      }
      if (entry.shortfall !== null) advice.push(`When it was built, ${entry.shortfall}`);
      return {
        tool: entry.tool,
        blockCount: entry.blockCount,
        bounds: entry.bounds,
        dimension: entry.dimension,
        complete: advice.length === 0,
        piecesRestored: restored.length,
        piecesFailed: failed.length,
        remaining: this.entries.length,
        advice: advice.length > 0 ? advice.join(' ') : null,
      };
    });
  }
}
