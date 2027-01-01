// The bridge between the MCP server and the Script API.
//
// Requests arrive as `/scriptevent mcp:<action> <id> <json>`, sent over the WebSocket the MCP
// server already holds. Answers go back as chat, which arrives on that same socket as a
// PlayerMessage frame. No networking is needed from inside the game, which is the point: a
// client cannot open a socket, and @minecraft/server-net is documented as dedicated-server
// only.
//
// ## Three things that took several sessions to find
//
// `world.sendMessage` does not reach the socket. `player.runCommand('tell ...')` does. The
// first bridge used only sendMessage and looked completely dead; measured side by side, the
// API path delivered nothing and the command path delivered everything.
//
// `dimension.runCommand` is not the way in. The command has to go through a player - which
// also means nothing can be said before one exists, so the boot notice waits rather than
// firing on the first tick.
//
// A chat line over about 505 characters vanishes *whole* rather than being truncated. That is
// why `readregion` splits its answer and says up front how many parts to expect: a dropped
// line is otherwise invisible, because everything that does arrive is well-formed.
//
// ## Why the module version is pinned to 2.1.0
//
// Fourteen versions from 1.7.0 up were installed side by side and only 2.1.0 answered.
// `min_engine_version` turned out not to matter: the same script worked at 1.18.30 and at
// 1.21.0.

import { world, system } from '@minecraft/server';

const TAG = 'MCPB';

/**
 * Bumped whenever the wire format or the handler set changes.
 *
 * The MCP server compares this against what it expects and says so when they differ, because
 * they have differed before without anyone noticing: pack folders are only scanned when the
 * game launches, so replacing the files and reloading the world leaves the old script running.
 * A design decision was recorded as done on that basis and was not in effect in the game for a
 * day. `world.bridge_status` is the check.
 *
 * It is written three times in the manifest as well, once in the pack's name. A world keeps
 * the version it was given when a newer one is installed, and the name is all its owner has to
 * tell the two apart by.
 */
const VERSION = '0.6.0';

/** Whoever ran the command being answered. Every handler finishes before the next begins. */
let asker = null;

/**
 * The player to answer, and to stand in for.
 *
 * Not simply the first player in the world: in a class that is whoever joined first, who would
 * get somebody else's answers in their chat and decide which dimension was read. Only when the
 * game does not say who asked, or they have left, is anybody better than nobody.
 */
function whoAsked() {
  const players = world.getPlayers();
  return players.find((player) => asker !== null && player.id === asker.id) || players[0];
}

/** The dimension a read means: the one it names, or else the one the asker is in. */
function dimensionFor(args) {
  const player = args.dimension ? null : whoAsked();
  const name = args.dimension || (player ? player.dimension.id.replace('minecraft:', '') : 'overworld');
  return { name, dimension: world.getDimension(name) };
}

/**
 * The output path.
 *
 * `tell @s` rather than `say`, because `say` broadcasts: a 4096-block read puts 172 lines in
 * front of everyone in the world, which in a classroom is the whole chat gone. A private
 * message is never sent to the rest of the class at all.
 *
 * Both were measured side by side. Both reach the socket, and the ceilings are within seven
 * characters of each other, so nothing is given up by choosing the quiet one.
 *
 * Hiding the chat instead was the other candidate, and it is not available. `/hud` takes
 * hotbar, crosshair, paperdoll, armor, health, progress_bar, hunger, air_bubbles,
 * horse_health, status_effects, item_text and all - enumerated by asking the game rather than
 * by guessing - and `chat` is not among them. So the lines still land in the operator's own
 * chat, which is acceptable: they are the one driving this.
 *
 * `world.sendMessage` is not an option however tempting it looks. It prints in the game and
 * fires nothing, because PlayerMessage is a *player* event. That cost three sessions.
 */
function send(text) {
  const player = whoAsked();
  if (!player) return false;
  try {
    player.runCommand('tell @s ' + text);
    return true;
  } catch {
    return false;
  }
}

/**
 * JSON with no `@` in it.
 *
 * `tell` reads selectors in its message as well as in its target. `@s` goes out as the player's
 * name, and an `@e[...]` that matches nobody takes the whole line with it - so a refused camera
 * command, which always quotes one, could not be reported at all. An `@` only ever occurs
 * inside a string here, where the escape means the same thing and the server's parser undoes it.
 */
function encode(payload) {
  return JSON.stringify(payload).replace(/@/g, '\\u0040');
}

function reply(id, payload) {
  return send(TAG + '|' + id + '|' + encode(payload));
}

function fail(id, error) {
  const room = MAX_LINE_BYTES - byteLength(TAG + '|' + id + '|');
  reply(id, fitted({ ok: false, error: String((error && error.message) || error) }, room));
}

/**
 * The longest line this sends, in bytes, counted from the tag.
 *
 * 481 characters arrived and 487 did not. Bytes rather than characters because which of the
 * two the game counts has not been measured, and a name tag in Japanese is three times as many.
 */
const MAX_LINE_BYTES = 440;

/** UTF-8 length. The script runtime has no TextEncoder. */
function byteLength(text) {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Cut to a number of bytes, with an ellipsis so that it shows. */
function shorten(text, maxBytes) {
  if (byteLength(text) <= maxBytes) return text;
  let kept = '';
  let bytes = 3;
  for (const char of text) {
    bytes += byteLength(char);
    if (bytes > maxBytes) break;
    kept += char;
  }
  return kept + '\u2026';
}

/**
 * An answer that carries a list, over as many lines as it takes.
 *
 * A list in one line is an answer that disappears: seven sheep or eight stacks in a chest went
 * past the limit, the line vanished whole, and the server reported an add-on that was not
 * loaded. So each line is filled by measuring it, and the header says how many to expect.
 */
function replyList(id, header, items) {
  // `MCPB|<id>.<part>|{"part":<part>,"items":[]}`, with room for a four-digit part.
  const room = MAX_LINE_BYTES - byteLength(TAG + '|' + id + '.9999|{"part":9999,"items":[]}');
  const groups = [];
  let used = room;
  for (const original of items) {
    const item = fitted(original, room);
    const size = byteLength(encode(item)) + 1;
    if (used + size > room) {
      groups.push([]);
      used = 0;
    }
    groups[groups.length - 1].push(item);
    used += size;
  }

  reply(id, Object.assign({}, header, { parts: groups.length }));
  groups.forEach((group, part) => reply(id + '.' + part, { part, items: group }));
}

/** An item that fits on a line by itself, its longest text cut down if that is what it takes. */
function fitted(item, room) {
  let copy = item;
  while (byteLength(encode(copy)) + 1 > room) {
    let longest = null;
    for (const key of Object.keys(copy)) {
      if (typeof copy[key] !== 'string') continue;
      if (longest === null || byteLength(copy[key]) > byteLength(copy[longest])) longest = key;
    }
    const size = longest === null ? 0 : byteLength(copy[longest]);
    if (size < 8) return copy;
    copy = Object.assign({}, copy, { [longest]: shorten(copy[longest], Math.floor(size * 0.75)) });
  }
  return copy;
}

/**
 * The lowest and highest block of a dimension, or null where the game will not say.
 *
 * Asked rather than known, because a behaviour pack can change it. `heightRange.max` is the
 * height above the top block - 320 in a world whose last block is 319 - and dimensions are cut
 * in sixteens, so a multiple of sixteen is that and anything else would be a block.
 */
function heightsOf(dimension) {
  try {
    const { min, max } = dimension.heightRange;
    return [min, max % 16 === 0 ? max - 1 : max];
  } catch {
    return null;
  }
}

/** Refuses heights the dimension does not have, which are not chunks waiting to be loaded. */
function requireHeights(dimension, name, low, high) {
  const heights = heightsOf(dimension);
  if (heights === null || (low >= heights[0] && high <= heights[1])) return;
  const where = low === high ? 'y=' + low : 'y=' + low + ' to ' + high;
  throw new Error(where + ' is outside the ' + name + ', which runs from y=' + heights[0] + ' to y=' + heights[1]);
}

const handlers = {
  /** Proves the pack is live, and which version of it is. */
  ping(id) {
    const heights = {};
    for (const name of ['overworld', 'nether', 'the_end']) {
      try {
        const range = heightsOf(world.getDimension(name));
        if (range !== null) heights[name] = range;
      } catch { /* a dimension this world does not have */ }
    }
    reply(id, {
      ok: true,
      version: VERSION,
      tick: system.currentTick,
      players: world.getPlayers().length,
      heights,
    });
  },

  /**
   * One block, exactly - with its states, which no command can report.
   *
   * `getBlock` returns undefined for a chunk that is not loaded. That is reported as its own
   * answer rather than as air: "nothing there" and "not looked at" are different, and
   * flattening them would have the model believe it had seen an empty space.
   */
  getblock(id, args) {
    const { name: where, dimension } = dimensionFor(args);
    requireHeights(dimension, where, args.y, args.y);
    const block = dimension.getBlock({ x: args.x, y: args.y, z: args.z });
    if (!block) {
      reply(id, { ok: false, error: 'chunk not loaded', x: args.x, y: args.y, z: args.z, dimension: where });
      return;
    }
    let states = {};
    try {
      states = block.permutation.getAllStates();
    } catch {
      /* older runtimes name this differently; the id alone is still worth having */
    }
    reply(id, { ok: true, name: block.typeId, states, x: args.x, y: args.y, z: args.z, dimension: where });
  },

  /**
   * A box of blocks, split across as many chat lines as it takes.
   *
   * `perMessage` is the caller's decision because how much fits in one line depends on how
   * long the block names turn out to be, and the names are what the read is for. Measured: a
   * region of air, stone and dirt takes 64 per line comfortably, and one of
   * `waxed_oxidized_cut_copper_stairs` loses every line at 24. The server starts at 24 and
   * halves when an answer comes back with a part missing.
   *
   * The header's `parts` is what makes that detectable. Without it a reply that dropped a line
   * would look like a smaller region, and the model would be told about a space it had only
   * partly seen.
   */
  readregion(id, args) {
    const { name: where, dimension } = dimensionFor(args);
    requireHeights(dimension, where, args.y1, args.y2);
    const perMessage = args.perMessage || 24;
    const names = [];
    let missing = 0;

    for (let x = args.x1; x <= args.x2; x++) {
      for (let y = args.y1; y <= args.y2; y++) {
        for (let z = args.z1; z <= args.z2; z++) {
          const block = dimension.getBlock({ x, y, z });
          if (!block) {
            missing++;
            names.push(null);
          } else {
            names.push(block.typeId.replace('minecraft:', ''));
          }
        }
      }
    }

    const parts = Math.ceil(names.length / perMessage);
    reply(id, {
      ok: true,
      total: names.length,
      missing,
      parts,
      dimension: where,
      size: [args.x2 - args.x1 + 1, args.y2 - args.y1 + 1, args.z2 - args.z1 + 1],
      origin: [args.x1, args.y1, args.z1],
    });
    for (let part = 0; part < parts; part++) {
      reply(id + '.' + part, { part, blocks: names.slice(part * perMessage, (part + 1) * perMessage) });
    }
  },

  /**
   * Entities near a point - which the world file cannot give.
   *
   * This is what the add-on is actually for. Bulk block reading could go to the database: it
   * has the blocks with their states already, unlimited in area. What the database does not
   * have is anything live - where a mob is right now, what is in a chest, who is standing
   * where - and it needs a flush before it has anything at all.
   */
  entities(id, args) {
    const { name: where, dimension } = dimensionFor(args);
    const found = dimension.getEntities({
      location: { x: args.x, y: args.y, z: args.z },
      maxDistance: args.radius || 16,
    });

    const entities = found.slice(0, args.limit || 20).map((entity) => {
      const at = entity.location;
      const record = {
        type: entity.typeId,
        x: Math.round(at.x * 10) / 10,
        y: Math.round(at.y * 10) / 10,
        z: Math.round(at.z * 10) / 10,
      };
      // Not every entity has every component, and asking for one it lacks throws rather than
      // returning nothing - so each is its own attempt.
      try {
        const health = entity.getComponent('health');
        if (health) record.health = Math.round(health.currentValue);
      } catch { /* no health component */ }
      try {
        if (entity.nameTag) record.name = entity.nameTag;
      } catch { /* no name */ }
      return record;
    });

    replyList(id, { ok: true, total: found.length, returned: entities.length, dimension: where }, entities);
  },

  /**
   * What is in a container - also absent from any command.
   *
   * The database does hold chest contents, but reading them means decoding a BlockEntity
   * record and waiting for a flush; this answers now.
   */
  container(id, args) {
    const { name: where, dimension } = dimensionFor(args);
    requireHeights(dimension, where, args.y, args.y);
    const block = dimension.getBlock({ x: args.x, y: args.y, z: args.z });
    if (!block) {
      reply(id, { ok: false, error: 'chunk not loaded', dimension: where });
      return;
    }
    let inventory = null;
    try {
      inventory = block.getComponent('inventory');
    } catch { /* not a container */ }
    if (!inventory) {
      reply(id, { ok: false, error: 'not a container', name: block.typeId, dimension: where });
      return;
    }

    const container = inventory.container;
    const items = [];
    for (let slot = 0; slot < container.size; slot++) {
      const item = container.getItem(slot);
      if (item) items.push({ slot, type: item.typeId, amount: item.amount });
    }
    replyList(id, { ok: true, name: block.typeId, size: container.size, dimension: where }, items);
  },

  // --- filming -------------------------------------------------------------------------------
  //
  // These three are the only handlers that are not a question with an answer. They exist
  // because `camera ... ease 7` returns the moment the game receives it and interpolates for
  // seven seconds afterwards: whoever sends the next shot has to wait, and the MCP server
  // cannot. A model has no sleep, and a tool call that waited would hit the client's sixty
  // second timeout long before a filmed sequence ended.
  //
  // So the waiting happens here, where `system.runTimeout` counts ticks exactly.
  //
  // Nothing in this section decides anything. The server compiles the whole timeline down to
  // "at tick N, run these commands" and sends it; this plays it back without reading it. That
  // is deliberate: this file only runs inside Minecraft, so anything it decided could not be
  // tested, whereas the compiler on the server has a test for every rule.
  //
  // And nothing here says anything. `reply` is called once, when a timeline is accepted, and
  // once more if someone asks. A progress line in the middle of a take would be in the
  // recording.

  /**
   * One part of a timeline.
   *
   * Timelines arrive in parts for the same reason answers leave in parts: a single
   * `/scriptevent` can only carry so much, and twenty shots of coordinates is past it. `of`
   * is what makes a lost part detectable - without it a timeline missing its middle would
   * play as a shorter sequence and look like a directing decision.
   */
  camload(id, args) {
    if (!pending || pending.take !== args.take) {
      pending = { take: args.take, of: args.of, parts: {} };
    }
    pending.parts[args.part] = args.entries;
    reply(id, { ok: true, take: args.take, have: Object.keys(pending.parts).length, of: pending.of });
  },

  /**
   * Play what was loaded.
   *
   * Answers immediately with what it is about to do, not with what happened. "Started" is the
   * only honest thing to say at this point, and `camstatus` is how the rest is found out -
   * after the take, so the question itself is not in the recording.
   */
  camshoot(id, args) {
    if (!pending || pending.take !== args.take) {
      fail(id, 'no timeline loaded for take ' + args.take);
      return;
    }
    // Joined in part order, then regrouped. The parts are cut by *command* rather than by
    // moment, because a single moment can hold sixteen commands - `restore` does - and a
    // scriptevent was measured to carry only about 281 characters, with a dead connection as
    // the penalty for going over. So a cut can land in the middle of a moment, and putting the
    // pieces back is what makes where it landed invisible.
    const entries = [];
    for (let part = 0; part < pending.of; part++) {
      const held = pending.parts[part];
      if (!held) {
        fail(id, 'take ' + args.take + ' is missing part ' + part + ' of ' + pending.of);
        pending = null;
        return;
      }
      for (const entry of held) entries.push(entry);
    }
    pending = null;

    // Consecutive entries on the same tick are one moment. Order within a moment is kept, and
    // has to be: `follow` puts a teleport before the camera move, and the other way round
    // films the place the camera just left.
    const steps = [];
    for (const entry of entries) {
      const last = steps[steps.length - 1];
      if (last && last[0] === entry[0]) last[1].push(entry[1]);
      else steps.push([entry[0], [entry[1]]]);
    }

    // A second take replaces the first rather than overlapping it. Two timelines driving one
    // camera would interleave their commands and neither would be the sequence anyone asked
    // for. Reported, because silently dropping the earlier one is the kind of thing that only
    // shows up on playback.
    const replaced = stopPlaying();

    playing = {
      take: args.take,
      asker,
      steps,
      index: 0,
      totalTicks: args.totalTicks || 0,
      startedAt: system.currentTick,
      handle: null,
      failures: [],
      dropped: 0,
      done: false,
    };
    scheduleNext(steps.length > 0 ? steps[0][0] : 0);

    reply(id, {
      ok: true,
      take: args.take,
      // Counts, not the timeline. Echoing the steps back would be hundreds of characters and
      // a chat line over about 505 vanishes whole, so the acknowledgement itself would be the
      // thing that went missing.
      steps: steps.length,
      shots: args.shots || 0,
      totalTicks: playing.totalTicks,
      replaced,
    });
  },

  /** Where the take got to, and anything that went wrong while nobody was being told. */
  camstatus(id) {
    if (!playing) {
      reply(id, { ok: true, playing: false, take: null });
      return;
    }
    replyList(id, {
      ok: true,
      playing: !playing.done,
      take: playing.take,
      step: playing.index,
      steps: playing.steps.length,
      tick: system.currentTick - playing.startedAt,
      totalTicks: playing.totalTicks,
      dropped: playing.dropped,
    }, playing.failures);
  },

  /** Stop. The camera stays where the take left it; `restore` never runs. */
  camstop(id) {
    const at = playing ? system.currentTick - playing.startedAt : 0;
    const stopped = stopPlaying();
    reply(id, { ok: true, stopped, tick: at });
  },
};

// --- the player piano ----------------------------------------------------------------------
// A timeline being assembled, and a timeline being played. One of each: a camera is one
// camera, and a second take means the first one is over.

let pending = null;
let playing = null;

/** How many failed commands are named before the rest are only counted. */
const MAX_NAMED_FAILURES = 32;

function stopPlaying() {
  if (!playing) return false;
  if (playing.handle !== null) system.clearRun(playing.handle);
  const wasRunning = !playing.done;
  playing = null;
  return wasRunning;
}

function scheduleNext(delayTicks) {
  playing.handle = system.runTimeout(runStep, delayTicks < 0 ? 0 : delayTicks);
}

function runStep() {
  if (!playing) return;
  const step = playing.steps[playing.index];
  if (!step) {
    playing.done = true;
    playing.handle = null;
    return;
  }

  asker = playing.asker;
  const player = whoAsked();
  for (const command of step[1]) {
    try {
      if (!player) throw new Error('nobody is in the world');
      // A target that matches nobody is not an exception, only a count of nothing done.
      const result = player.runCommand(command);
      if (result && result.successCount === 0) {
        throw new Error('the game accepted it and did nothing, which usually means its target matched nobody');
      }
    } catch (error) {
      // Kept, not swallowed. A shot whose command was refused leaves the camera where the
      // previous one put it, so the recording has a held frame where a move should be - which
      // is invisible until someone watches it back and cannot explain the cut.
      if (playing.failures.length < MAX_NAMED_FAILURES) {
        playing.failures.push({
          tick: step[0],
          command: command,
          error: String((error && error.message) || error),
        });
      } else {
        playing.dropped++;
      }
    }
  }

  playing.index++;
  const next = playing.steps[playing.index];
  if (!next) {
    playing.done = true;
    playing.handle = null;
    return;
  }
  scheduleNext(next[0] - step[0]);
}

system.afterEvents.scriptEventReceive.subscribe((event) => {
  if (!event.id.startsWith('mcp:')) return;
  const action = event.id.slice(4);
  asker = event.sourceEntity || null;
  let id = '?';
  try {
    // `<requestId> <json>` - the id first, so a malformed body can still be answered.
    const space = event.message.indexOf(' ');
    id = space < 0 ? event.message : event.message.slice(0, space);
    const args = space < 0 ? {} : JSON.parse(event.message.slice(space + 1));

    const handler = handlers[action];
    if (!handler) {
      fail(id, 'no handler for ' + action);
      return;
    }
    handler(id, args);
  } catch (error) {
    fail(id, error);
  }
});

// A player has to exist before anything can be said, so this waits rather than firing on the
// first tick - the earlier version announced into a world with nobody in it.
system.runTimeout(() => {
  reply('boot', { ok: true, version: VERSION });
}, 60);
