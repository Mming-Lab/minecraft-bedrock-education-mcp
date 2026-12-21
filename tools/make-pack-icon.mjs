// Draws `addon/pack_icon.png`, the picture Minecraft shows beside the behaviour pack.
//
//   node tools/make-pack-icon.mjs
//
// The art is a bridge, because the pack is called MCP Bridge and a bridge is still legible at
// the size a pack list actually draws it. Everything else about it follows from that size:
// sixteen pixels square, five flat colours, and no anti-aliasing. Scaling is nearest-neighbour
// on purpose - a smoothed icon sits oddly in a list of pixel art, and the blur is what makes a
// small shape unreadable rather than what rescues it.
//
// There is no image library here, and there does not need to be one: `src/render/png.ts`
// already encodes a PNG from raw bytes for `plan.preview`, so this borrows that and stays a
// dependency-free script. It reads from `dist/`, like the tests do, so `npm run build` has to
// have run.
//
// The output is committed rather than generated during a build. `addon/` is copied into a
// world as it stands, so the file has to be in the repository. `test/pack-icon.test.mjs`
// redraws it and compares bytes, so the committed picture cannot drift away from this source.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from '../dist/render/png.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ICON = path.join(HERE, '..', 'addon', 'pack_icon.png');

/**
 * A deck from bank to bank, one pier under the middle, and sky through the two spans.
 *
 * The first attempt drew two piers in the same lit stone as the deck, and at icon size the
 * three merged into one shape that read as a table rather than a bridge. Two things fixed it:
 * the pier is in the shadow tone, so it sits behind the deck instead of continuing it, and
 * there is one pier rather than two, so what is left is the silhouette a bridge actually has -
 * a line across, broken once.
 */
const ART = [
  '................',
  '................',
  '................',
  '................',
  '################',
  '================',
  '===...====...===',
  '==.....==.....==',
  '==.....==.....==',
  '==.....==.....==',
  '==.....==.....==',
  '==.....==.....==',
  '==.....==.....==',
  'gg.....==.....gg',
  'dd.....==.....dd',
  'dd.....==.....dd',
];

const PALETTE = {
  '.': [0x1a, 0x22, 0x38], // sky
  '#': [0x9a, 0x9a, 0x96], // stone, lit
  '=': [0x6b, 0x6b, 0x68], // stone, in shadow
  g: [0x5b, 0x8c, 0x3a], // grass
  d: [0x7a, 0x52, 0x30], // dirt
};

/** How many output pixels one square of the art becomes. 16 x 16 gives the 256 Minecraft wants. */
const SCALE = 16;

/**
 * The icon as PNG bytes.
 *
 * Exported rather than only written to disk so the test can redraw it without touching the
 * filesystem, which is what makes "the committed file still matches its source" a cheap check.
 */
export function renderPackIcon() {
  const size = ART.length * SCALE;
  const rgb = new Uint8Array(size * size * 3);

  for (let y = 0; y < size; y++) {
    const row = ART[Math.floor(y / SCALE)];
    for (let x = 0; x < size; x++) {
      const colour = PALETTE[row[Math.floor(x / SCALE)]];
      if (colour === undefined) {
        throw new Error(`no colour for ${JSON.stringify(row[Math.floor(x / SCALE)])} in the art`);
      }
      const at = (y * size + x) * 3;
      rgb[at] = colour[0];
      rgb[at + 1] = colour[1];
      rgb[at + 2] = colour[2];
    }
  }

  return encodePng(size, size, rgb);
}

// Only writes when run directly, so importing it from the test draws without touching the file.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(ICON, renderPackIcon());
  console.log(`wrote ${ICON}`);
}
