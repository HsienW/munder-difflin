'use strict';

// A config.json saved by 0.5.5 or earlier holds the default `enabled: true`
// for filesystem and git. That must not count as consent for the write tier.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

// config.ts finds its file through the host's office paths. Point them at a
// throwaway folder so this test never touches the real application config.
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mcp-write-tier-'));
loadTs('src/core/paths.ts').setOfficePaths({
  userData: () => userData,
  bundled: (name) => path.join(userData, name)
});

const { readConfig, writeConfig, resetConfig, withMcpWriteTier, PRE_V056_DEFAULT_ON_WRITE_MCP } = loadTs('src/main/config.ts');
const { effectiveMcp } = loadTs('src/shared/agentMcp.ts');
const { MCP_CATALOG } = loadTs('src/shared/mcpCatalog.ts');

const configFile = path.join(userData, 'config.json');
const onDisk = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

// The mcpDefaults block exactly as 0.4.6 to 0.5.5 seeded and saved it.
const LEGACY_MCP_DEFAULTS = {
  'sequential-thinking': { enabled: true },
  time: { enabled: true },
  fetch: { enabled: true },
  context7: { enabled: true },
  filesystem: { enabled: true },
  git: { enabled: true },
  'github-token': { enabled: false },
  db: { enabled: false },
  'search-with-key': { enabled: false },
  'email-calendar': { enabled: false }
};

test('a pre-0.5.6 saved default does not arm filesystem or git', () => {
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ harnessHome: userData, mcpDefaults: LEGACY_MCP_DEFAULTS }, null, 2));

  const cfg = readConfig();

  assert.equal(cfg.mcpDefaults.filesystem.enabled, false);
  assert.equal(cfg.mcpDefaults.git.enabled, false);
  // What the launch path hands to hive.ts for an agent with no own rows.
  const launched = effectiveMcp(cfg.mcpDefaults, undefined, 'jim');
  assert.equal(launched.filesystem.enabled, false);
  assert.equal(launched.git.enabled, false);

  // The safe read only servers and every other row keep what was saved.
  for (const id of ['sequential-thinking', 'time', 'fetch', 'context7']) {
    assert.equal(cfg.mcpDefaults[id].enabled, true, id);
  }
  assert.deepEqual(cfg.mcpDefaults['github-token'], { enabled: false });

  // The change is saved, with its guard, so it happens once.
  const saved = onDisk();
  assert.equal(saved.mcpDefaults.filesystem.enabled, false);
  assert.equal(saved.mcpDefaults.git.enabled, false);
  assert.equal(saved.mcpWriteTierMigrated, true);
});

test('a yes given after the migration sticks', () => {
  const cur = readConfig();
  writeConfig({ mcpDefaults: { ...cur.mcpDefaults, filesystem: { enabled: true } } });

  const cfg = readConfig();
  assert.equal(cfg.mcpDefaults.filesystem.enabled, true);
  assert.equal(cfg.mcpDefaults.git.enabled, false);
  assert.equal(effectiveMcp(cfg.mcpDefaults, undefined, 'jim').filesystem.enabled, true);
  assert.equal(onDisk().mcpDefaults.filesystem.enabled, true);
});

test('a yes given after a settings reset sticks', () => {
  resetConfig();
  const cur = readConfig();
  writeConfig({ mcpDefaults: { ...cur.mcpDefaults, git: { enabled: true } } });

  // The next launch reads only the file: without the guard it would migrate
  // again and turn this yes off.
  assert.equal(onDisk().mcpDefaults.git.enabled, true);
  assert.equal(onDisk().mcpWriteTierMigrated, true);
});

test('every id the migration turns off is still a write server that ships off', () => {
  for (const id of PRE_V056_DEFAULT_ON_WRITE_MCP) {
    const entry = MCP_CATALOG.find((e) => e.id === id);
    assert.ok(entry, `${id} is in the catalog`);
    assert.notEqual(entry.tier, 'safe-readonly', id);
    assert.equal(entry.defaultEnabled, false, id);
  }
});

test('the migration leaves malformed or unusual rows as they are', () => {
  for (const rows of [undefined, null, [], 'filesystem', -1]) {
    assert.deepEqual(withMcpWriteTier({ mcpDefaults: rows }).mcpDefaults, rows, String(rows));
  }
  // Only the literal true is consent to hive.ts, so only it is turned off.
  const odd = {
    filesystem: null,
    git: { enabled: 'true' },
    time: { enabled: true },
    'not-in-catalog': { enabled: true }
  };
  assert.deepEqual(withMcpWriteTier({ mcpDefaults: odd }).mcpDefaults, odd);
  assert.deepEqual(withMcpWriteTier({ mcpDefaults: { git: { enabled: 1 } } }).mcpDefaults, { git: { enabled: 1 } });

  // Other fields on a row are kept, the input is not changed, and a
  // `__proto__` key from JSON stays an own key of the row map.
  const input = JSON.parse('{"__proto__":{"enabled":true},"filesystem":{"enabled":true,"note":"' + 'x'.repeat(100000) + '"}}');
  const out = withMcpWriteTier({ mcpDefaults: input }).mcpDefaults;
  assert.equal(out.filesystem.enabled, false);
  assert.equal(out.filesystem.note.length, 100000);
  assert.equal(input.filesystem.enabled, true);
  assert.equal({}.enabled, undefined);
});
