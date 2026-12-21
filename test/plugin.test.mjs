// The Claude Code plugin: its manifests, its launcher, and the skills that ship with it.
//
// The skills name tools by their server names, and nothing else connects the two. A tool
// renamed in src/tools/ would leave a skill telling the model to call something that does not
// exist - exactly the legacy server's failure, where descriptions advertised actions nobody
// had written. So every tool name a skill mentions is checked against the real surface.
//
//   node test/plugin.test.mjs

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allTools } from '../dist/tools/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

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

console.log('plugin');

const plugin = JSON.parse(read('.claude-plugin/plugin.json'));
const marketplace = JSON.parse(read('.claude-plugin/marketplace.json'));
const pkg = JSON.parse(read('package.json'));

test('the plugin name is kebab-case and not a reserved prefix', () => {
  assert.match(plugin.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.doesNotMatch(plugin.name, /^(claude|anthropic|anthropics|cc-plugin)-/);
});

test('the marketplace lists the plugin under the same name, from the repository root', () => {
  const entry = marketplace.plugins.find((p) => p.name === plugin.name);
  assert.ok(entry, `marketplace has no entry named ${plugin.name}`);
  assert.equal(entry.source, './');
  assert.ok(marketplace.owner?.name, 'marketplace needs owner.name');
});

test('the plugin version follows package.json', () => {
  assert.equal(plugin.version, pkg.version);
});

test('the MCP server is named like the repository config, so it replaces it', () => {
  // The repository's own .mcp.json is at the plugin root and is loaded too. The manifest's
  // server of the same name replaces it; a different name would start two servers.
  const local = JSON.parse(read('.mcp.json'));
  assert.deepEqual(Object.keys(plugin.mcpServers), Object.keys(local.mcpServers));
});

test('the server and the hook run a launcher that exists', () => {
  const launcher = 'plugin/start.mjs';
  assert.ok(existsSync(join(ROOT, launcher)));
  const server = Object.values(plugin.mcpServers)[0];
  assert.equal(server.args[0], `\${CLAUDE_PLUGIN_ROOT}/${launcher}`);
  const hook = plugin.hooks.SessionStart[0].hooks[0];
  assert.ok(hook.command.includes(`\${CLAUDE_PLUGIN_ROOT}/${launcher}`));
  assert.ok(hook.command.includes('--prepare'), 'the hook must build without starting a server');
});

const names = new Set(allTools.map((tool) => tool.name));
const skills = readdirSync(join(ROOT, 'skills'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

test('there are skills', () => {
  assert.ok(skills.length > 0);
});

for (const skill of skills) {
  const text = read(`skills/${skill}/SKILL.md`);

  test(`${skill}: frontmatter names the skill after its folder and describes it`, () => {
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
    assert.ok(front, 'SKILL.md must open with frontmatter');
    assert.match(front[1], new RegExp(`^name: ${skill}$`, 'm'));
    assert.match(front[1], /^description: .{40,}$/m);
  });

  test(`${skill}: every tool it names exists`, () => {
    const mentioned = [...text.matchAll(/`((?:build|plan|world|camera|assess)\.[a-z_]+)`/g)].map((m) => m[1]);
    assert.ok(mentioned.length > 0, 'a skill that names no tool is not teaching the tools');
    const missing = [...new Set(mentioned)].filter((name) => !names.has(name));
    assert.deepEqual(missing, [], `not tools: ${missing.join(', ')}`);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
