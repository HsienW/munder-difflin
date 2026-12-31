'use strict';

// The spawn path with an engine whose path has a space. Commands are looked up by the real PtyManager; only the
// PTY itself is a stand-in, so no engine and no installer runs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { createSpawnAgent } = loadTs('src/core/spawnAgent.ts');
const { PtyManager } = loadTs('src/main/pty.ts');
const { buildWorkerLaunch } = loadTs('src/main/workerLaunch.ts');
const { installInfoForProvider } = loadTs('src/shared/agentProvider.ts');
const { tokenizeCommand } = loadTs('src/shared/commandLine.ts');
const { buildSpawnCommand } = loadTs('src/renderer/src/store/config.ts');

const AGENT_ID = 'pty-engine-path';

/** A folder with a space in its name, and the path of an engine in it. */
function engineFolder(t, name = 'claude') {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'engine path '));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return { folder, engine: path.join(folder, process.platform === 'win32' ? `${name}.exe` : name) };
}

function spawnHost(config = {}) {
  const spawned = [];
  const cards = [];
  const agentRuns = new Map();
  const ptyManager = new PtyManager();
  ptyManager.spawn = (options) => { spawned.push(options); return { ok: true }; };
  // npm and Node count as present, so a missing engine never asks the network for a Node installer.
  const isCommandAvailable = ptyManager.isCommandAvailable.bind(ptyManager);
  const commandPath = ptyManager.commandPath.bind(ptyManager);
  ptyManager.isCommandAvailable = (command) => command === 'npm' || isCommandAvailable(command);
  ptyManager.commandPath = (command) => (command === 'node' ? process.execPath : commandPath(command));
  const spawnAgent = createSpawnAgent({
    ptyManager,
    launchEnvReady: async () => {},
    ptyOwners: new Map(),
    loginWatcher: { track() {} },
    pendingInstallRelaunch: new Map(),
    pendingCliMissing: new Map(),
    pendingCliSetup: new Map(),
    sendCliMissing: (_id, _owner, state) => cards.push(state),
    agentRuns,
    hive: { enabled: () => false },
    ptyToAgent: new Map(),
    workerWake: { noteSpawn() {} },
    integrations: { listSecretRefs: () => [], getSecret: () => undefined },
    brokerGrants: { grant: () => ({}), release() {} },
    enableCodexRemoteForSpawn: async () => false,
    worktreePaths: new Map(),
    worktreeFinalizing: new Map(),
    nextRestoreSlowSeq: () => 0,
    isPackaged: () => true,
    syncKeepAwake() {},
    spawnFailReason: () => 'other',
    ensureClaudePermissionsAccepted() {},
    modelForRole: () => undefined,
    readConfig: () => config
  });
  return { spawnAgent, spawned, cards, agentRuns };
}

const startOptions = (folder, command) => ({ id: AGENT_ID, cwd: folder, command, args: [], provider: 'claude', cols: 80, rows: 24 });

for (const { name, extra } of [
  { name: 'a person\'s start', extra: {} },
  { name: 'a temp\'s start', extra: { installNow: true } }
]) {
  test(`${name} runs an engine whose path has a space, with no card and no installer`, async (t) => {
    const { folder, engine } = engineFolder(t);
    fs.writeFileSync(engine, '');
    const host = spawnHost();
    const result = await host.spawnAgent({ ...startOptions(folder, engine), ...extra }, null);
    assert.equal(result.ok, true);
    assert.equal(result.cliMissing, undefined);
    assert.deepEqual(host.cards, []);
    assert.equal(host.spawned.length, 1);
    assert.equal(host.spawned[0].command, engine);
    assert.equal(host.spawned[0].shellScript, undefined);
  });
}

test('an engine that is not at its path still shows the install card, and nothing runs', async (t) => {
  const { folder, engine } = engineFolder(t);
  const host = spawnHost();
  const result = await host.spawnAgent(startOptions(folder, engine), null);
  assert.equal(result.cliMissing.provider, 'claude');
  assert.equal(host.cards.length, 1);
  assert.deepEqual(host.spawned, []);
});

test('a start that installs at once still runs the installer for an engine that is not at its path', async (t) => {
  const { folder, engine } = engineFolder(t);
  const host = spawnHost();
  const result = await host.spawnAgent({ ...startOptions(folder, engine), installNow: true }, null);
  assert.equal(result.ok, true);
  assert.equal(host.spawned.length, 1);
  assert.ok(host.spawned[0].shellScript.includes(installInfoForProvider('claude').command));
});

test('the sign in step keeps the whole path of the engine', async (t) => {
  const { folder, engine } = engineFolder(t);
  fs.writeFileSync(engine, '');
  const host = spawnHost();
  const result = await host.spawnAgent({ ...startOptions(folder, engine), noAutoInstall: true, manualSetup: true, loginScript: 'echo sign in' }, null);
  assert.equal(result.ok, true);
  assert.equal(host.spawned[0].command, engine);
  assert.equal(host.spawned[0].shellScript, 'echo sign in');
});

test('a temp with no engine named keeps the configured engine from its launch to its start', async (t) => {
  const { folder, engine } = engineFolder(t, 'gemini');
  fs.writeFileSync(engine, '');
  const launch = buildWorkerLaunch({ defaultCommand: `"${engine}"`, autoMode: true });
  const host = spawnHost({ autoMode: true });
  const result = await host.spawnAgent({
    id: AGENT_ID, cwd: folder, command: launch.bin, args: launch.args, cols: 80, rows: 24, installNow: true,
    hive: { id: AGENT_ID, name: 'Temp', role: 'temp', cwd: folder }
  }, null);
  assert.equal(result.ok, true);
  assert.equal(host.agentRuns.get(AGENT_ID).provider, 'gemini');
  assert.equal(host.spawned[0].command, engine);
  assert.deepEqual(host.spawned[0].args, ['--approval-mode=yolo']);
});

for (const { name, provider, expected } of [
  { name: 'an agent saved without a provider', provider: undefined, expected: 'codex' },
  { name: 'an agent saved as custom', provider: 'custom', expected: 'custom' }
]) {
  test(`${name} starts as ${expected}`, async (t) => {
    const { folder, engine } = engineFolder(t, 'codex');
    fs.writeFileSync(engine, '');
    const host = spawnHost();
    const result = await host.spawnAgent({ ...startOptions(folder, engine), provider }, null);
    assert.equal(result.ok, true);
    assert.equal(host.agentRuns.get(AGENT_ID).provider, expected);
  });
}

for (const { name, executable } of [
  { name: 'a plain name', executable: () => 'codex' },
  { name: 'a path with a space', executable: (engine) => engine }
]) {
  test(`spaces around ${name} do not hide which engine it is`, async (t) => {
    const { folder, engine } = engineFolder(t, 'codex');
    const host = spawnHost();
    const result = await host.spawnAgent({ ...startOptions(folder, ` ${executable(engine)} `), provider: undefined, noAutoInstall: true }, null);
    assert.equal(result.ok, true);
    assert.equal(host.agentRuns.get(AGENT_ID).provider, 'codex');
  });
}

test('Codex keeps its path and read-only from the Add Agent command to its start', async (t) => {
  const { folder, engine } = engineFolder(t, 'codex');
  fs.writeFileSync(engine, '');
  const config = { defaultCommand: `"${engine}" --sandbox read-only`, autoMode: true };
  const [command, ...args] = tokenizeCommand(buildSpawnCommand(config, undefined, 'codex'));
  const host = spawnHost(config);
  const result = await host.spawnAgent({
    ...startOptions(folder, command), args, provider: 'codex',
    hive: { id: AGENT_ID, name: 'Codex', provider: 'codex', cwd: folder }
  }, null);
  assert.equal(result.ok, true);
  assert.equal(host.spawned[0].command, engine);
  assert.deepEqual(host.spawned[0].args, ['--cd', folder, '--sandbox', 'read-only']);
});
