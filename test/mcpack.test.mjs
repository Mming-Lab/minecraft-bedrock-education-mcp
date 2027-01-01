// The .mcpack a teacher double-clicks.
//
//   node test/mcpack.test.mjs
//
// It is read back here by following the central directory, which is how a zip is meant to be
// read, and not by reversing what the writer did.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

import { makePack } from '../tools/make-mcpack.mjs';

const ADDON = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'addon');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${error.message}`);
  }
}

function unzip(zip) {
  const end = zip.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  const files = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    assert.equal(zip.toString('latin1', at, at + 4), 'PK\x01\x02');
    const crc = zip.readUInt32LE(at + 16);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = inflateRawSync(zip.subarray(start, start + packed));
    assert.equal(data.length, size, `${name}: size`);
    assert.equal(crc32(data), crc, `${name}: checksum`);
    files.set(name, data);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  assert.equal(at, end, 'the directory does not end where the end record begins');
  return files;
}

console.log('mcpack');

test('it holds the add-on, file for file, with the manifest at the top', () => {
  const files = unzip(makePack());
  const expected = fs.readdirSync(ADDON, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  assert.equal(files.size, expected.length);
  assert.ok(files.has('manifest.json'), [...files.keys()].join(', '));
  for (const [name, data] of files) {
    assert.ok(data.equals(fs.readFileSync(path.join(ADDON, name))), `${name} differs`);
  }
});

test('the same add-on gives the same bytes', () => {
  assert.ok(makePack().equals(makePack()));
});

test('the version is the same everywhere it is written', () => {
  // The game decides whether a pack is an update from the manifest. The server decides whether
  // to ask for one by comparing that manifest with what the running script says. Two numbers that
  // disagree strand the user: the pack is current, and the server goes on asking for it.
  const manifest = JSON.parse(fs.readFileSync(path.join(ADDON, 'manifest.json'), 'utf8'));
  const script = fs.readFileSync(path.join(ADDON, 'scripts', 'main.js'), 'utf8');
  const version = manifest.header.version.join('.');
  // Versions sit side by side in the game's list and nothing else there tells them apart.
  assert.equal(manifest.header.name, `MCP Bridge ${version}`, 'the name');
  assert.equal(script.match(/^const VERSION = '([^']+)'/m)?.[1], version, 'main.js');
  for (const module of manifest.modules) assert.equal(module.version.join('.'), version, 'the module');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
