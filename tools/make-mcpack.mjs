#!/usr/bin/env node
/**
 * Packs `addon/` into `mcp-bridge.mcpack`, which the game installs when it is opened.
 *
 *   node tools/make-mcpack.mjs [output file]
 *
 * An .mcpack is a zip with the manifest at its top level. It is written here rather than with a
 * library because the format needed is forty lines, and rather than with a `zip` command because
 * Windows has none. Names are sorted and the timestamp is fixed, so the same add-on always gives
 * the same bytes.
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADDON = join(ROOT, 'addon');

/** 1980-01-01, the earliest a zip can say. */
const DOS_DATE = (1 << 5) | 1;
const DEFLATE = 8;
const VERSION_NEEDED = 20;

/** Every file under `dir`, with the forward-slashed name a zip wants. */
function filesIn(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => ({ name: relative(dir, path).split(sep).join('/'), data: readFileSync(path) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export function makePack(dir = ADDON) {
  const body = [];
  const directory = [];
  let offset = 0;

  const files = filesIn(dir);
  for (const { name, data } of files) {
    const packed = deflateRawSync(data);
    const title = Buffer.from(name, 'utf8');

    // What the two headers share, from "version needed" to the name's length.
    const common = Buffer.alloc(24);
    common.writeUInt16LE(VERSION_NEEDED, 0);
    common.writeUInt16LE(DEFLATE, 4);
    common.writeUInt16LE(DOS_DATE, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(title.length, 22);

    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, Buffer.alloc(2), title, packed]);

    const tail = Buffer.alloc(16);
    tail.writeUInt32LE(offset, 12);
    directory.push(
      Buffer.from('PK\x01\x02', 'latin1'), Buffer.from([VERSION_NEEDED, 0]), common, tail, title
    );

    body.push(local);
    offset += local.length;
  }

  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, index, end]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(process.argv[2] ?? join(ROOT, 'mcp-bridge.mcpack'));
  const pack = makePack();
  writeFileSync(out, pack);
  console.log(`${out} (${pack.length} bytes)`);
}
