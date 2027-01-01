// A world small enough to hold in a Map, which answers the commands that place things.
//
// For the tests that ask what is standing afterwards rather than which commands were sent.
// Measured on Education Edition 1.26.34 (tools/live-probe, undo-facts): /structure keeps air,
// is refused whole when it touches anything unloaded, and answers a name it does not know with
// the same negative code as everything else. Commands land in the player's dimension.

const CODES = ['overworld', 'nether', 'the_end'];

export class FakeWorld {
  constructor() {
    this.dimension = 'overworld';
    /** "dimension|x,y,z" -> block. Anything absent is air. */
    this.blocks = new Map();
    this.structures = new Map();
    /** Every command, in order. */
    this.sent = [];
    /** Which chunks a command may touch. All of them unless a test says otherwise. */
    this.loaded = () => true;
    this.run = this.run.bind(this);
  }

  at(x, y, z, dimension = this.dimension) {
    return this.blocks.get(`${dimension}|${x},${y},${z}`) ?? 'air';
  }

  set(x, y, z, block, dimension = this.dimension) {
    const key = `${dimension}|${x},${y},${z}`;
    if (block === 'air') this.blocks.delete(key);
    else this.blocks.set(key, block);
  }

  /** What a world has after it is closed and opened again. */
  reopen() {
    this.structures.clear();
  }

  /** Stands in for the add-on's region read. `reads` is how many have been asked for. */
  reads = 0;
  request = async (action, args) => {
    if (action !== 'readregion') throw new Error(`no handler for ${action}`);
    this.reads++;
    const dimension = args.dimension ?? this.dimension;
    const blocks = [];
    for (let x = args.x1; x <= args.x2; x++)
      for (let y = args.y1; y <= args.y2; y++)
        for (let z = args.z1; z <= args.z2; z++)
          blocks.push(this.loaded(x >> 4, z >> 4) ? this.at(x, y, z, dimension).split('[')[0].split(' ')[0] : null);
    return { header: { ok: true, total: blocks.length, parts: 1, dimension }, parts: [{ part: 0, blocks }] };
  };

  async run(commandLine) {
    this.sent.push(commandLine);
    const ok = (data = {}) => ({ commandLine, statusCode: 0, statusMessage: 'ok', data });
    const no = (statusMessage) => ({ commandLine, statusCode: -2147352576, statusMessage, data: {} });
    const words = commandLine.split(' ');
    const numbers = (from, count) => words.slice(from, from + count).map(Number);
    const cells = ([ax, ay, az, bx, by, bz]) => {
      const list = [];
      for (let x = Math.min(ax, bx); x <= Math.max(ax, bx); x++)
        for (let y = Math.min(ay, by); y <= Math.max(ay, by); y++)
          for (let z = Math.min(az, bz); z <= Math.max(az, bz); z++) list.push([x, y, z]);
      return list;
    };
    const reachable = (list) => list.every(([x, , z]) => this.loaded(x >> 4, z >> 4));

    if (words[0] === 'querytarget') {
      const position = { x: 0.5, y: 65.6, z: 0.5 };
      return ok({ details: JSON.stringify([{ position, yRot: 0, uniqueId: 'me', dimension: CODES.indexOf(this.dimension) }]) });
    }
    if (words[0] === 'fill' || words[0] === 'setblock') {
      const fill = words[0] === 'fill';
      const at = numbers(1, fill ? 6 : 3);
      const list = cells(fill ? at : [...at, ...at]);
      if (!reachable(list)) return no('outside of the world');
      for (const cell of list) this.set(...cell, words[fill ? 7 : 4].replace('minecraft:', ''));
      return ok();
    }
    if (words[0] === 'clone') {
      const list = cells(numbers(1, 6));
      const [fx, fy, fz] = numbers(1, 3);
      const [tx, ty, tz] = numbers(7, 3);
      const copy = list.map(([x, y, z]) => [x - fx + tx, y - fy + ty, z - fz + tz, this.at(x, y, z)]);
      if (words[11] === 'move') for (const cell of list) this.set(...cell, 'air');
      for (const cell of copy) this.set(...cell);
      return ok();
    }
    if (words[0] === 'structure') {
      const [, action, name] = words;
      if (action === 'delete') return this.structures.delete(name) ? ok() : no('no such structure');
      if (action === 'save') {
        if (words[3] === '~') {
          this.structures.set(name, []);
          return ok();
        }
        const list = cells(numbers(3, 6));
        if (!reachable(list)) return no('outside of the world');
        const [x0, y0, z0] = list[0];
        this.structures.set(name, list.map(([x, y, z]) => [x - x0, y - y0, z - z0, this.at(x, y, z)]));
        return ok();
      }
      const saved = this.structures.get(name);
      if (!saved) return no('no such structure');
      const [x0, y0, z0] = numbers(3, 3);
      const list = saved.map(([x, y, z, block]) => [x + x0, y + y0, z + z0, block]);
      if (!reachable(list)) return no('outside of the world');
      for (const cell of list) this.set(...cell);
      return ok();
    }
    return ok();
  }
}
