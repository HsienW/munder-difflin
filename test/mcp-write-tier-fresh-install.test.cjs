'use strict';

// Cases that need a process where the one-time migration has not run yet.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mcp-write-tier-new-'));
loadTs('src/core/paths.ts').setOfficePaths({
  userData: () => userData,
  bundled: (name) => path.join(userData, name)
});

const { readConfig, writeConfig } = loadTs('src/main/config.ts');

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

test('a yes in the first save of a new install sticks', () => {
  assert.equal(fs.existsSync(path.join(userData, 'config.json')), false);
  const cur = readConfig();
  assert.equal(cur.mcpDefaults.filesystem.enabled, false);

  writeConfig({ mcpDefaults: { ...cur.mcpDefaults, filesystem: { enabled: true } } });

  assert.equal(readConfig().mcpDefaults.filesystem.enabled, true);
});

test('a migration that cannot be saved still keeps filesystem and git off', (t) => {
  const configFile = path.join(userData, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ mcpDefaults: { filesystem: { enabled: true }, git: { enabled: true } } }));
  // Windows answers EPERM to a rename while another process holds the file.
  const realRename = fs.renameSync;
  t.after(() => { fs.renameSync = realRename; });
  fs.renameSync = () => { throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }); };
  t.mock.method(console, 'error', () => {});

  const failedSave = readConfig();
  assert.equal(failedSave.mcpDefaults.filesystem.enabled, false);
  assert.equal(failedSave.mcpDefaults.git.enabled, false);
  assert.equal(console.error.mock.callCount() >= 1, true, 'the failed save is reported');

  // The file was not saved, so a later read of it migrates and saves again.
  fs.renameSync = realRename;
  fs.utimesSync(configFile, new Date(), new Date(Date.now() + 5000));
  assert.equal(readConfig().mcpDefaults.filesystem.enabled, false);
  const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(saved.mcpDefaults.filesystem.enabled, false);
  assert.equal(saved.mcpWriteTierMigrated, true);
});
