// The add-on's pack icon, and the one thing that can go wrong with a committed binary.
//
//   node test/pack-icon.test.mjs
//
// `addon/` is copied into a world as-is, so the icon has to exist in the repository rather
// than be produced at build time. That means the committed PNG and the script that draws it
// can drift apart, and nothing would say so - the icon would simply stop matching the source
// anyone reads to find out what it looks like. So the second test redraws it and compares
// bytes. A change to the art is then a two-file commit, which is what it should be.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const ICON = path.join(ROOT, 'addon', 'pack_icon.png');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error.message}`);
  }
}

/** The eight bytes every PNG starts with. */
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

console.log('pack icon');

await test('pack_icon.png is a 256x256 PNG', () => {
  if (!fs.existsSync(ICON)) throw new Error('addon/pack_icon.png does not exist');
  const bytes = fs.readFileSync(ICON);

  if (!bytes.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('does not start with the PNG signature');
  }
  // IHDR is always the first chunk: 4 bytes length, 4 bytes type, then width and height.
  const type = bytes.subarray(12, 16).toString('ascii');
  if (type !== 'IHDR') throw new Error(`first chunk is ${type}, not IHDR`);

  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width !== 256 || height !== 256) {
    throw new Error(`is ${width}x${height}, not 256x256`);
  }
});

await test('pack_icon.png matches what the generator produces', async () => {
  const { renderPackIcon } = await import('../tools/make-pack-icon.mjs');
  const drawn = renderPackIcon();
  const committed = fs.readFileSync(ICON);

  if (!drawn.equals(committed)) {
    throw new Error(
      `the committed icon is ${committed.length} bytes and the generator draws ${drawn.length}; ` +
        'run `node tools/make-pack-icon.mjs` and commit the result'
    );
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
