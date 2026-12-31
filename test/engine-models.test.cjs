'use strict';

// md-models: which program an engine's command line names, for the install check and the sign in check.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { createEngineModels } = loadTs('src/core/engineModels.ts');
const { commandForExplicitProvider } = loadTs('src/shared/agentProvider.ts');

const WINDOWS_CLAUDE = 'C:\\Program Files\\Claude Code\\claude.exe';
const POSIX_CLAUDE = '/Applications/My Tools/claude';
const WINDOWS_CODEX = 'C:\\Program Files\\Codex\\codex.exe';

/** Reads Claude's row when `command` is its command line and only `program` is installed. */
async function readClaude(command, program) {
  const signInChecks = [];
  const engineModels = createEngineModels({
    where: 'this computer',
    appVersion: '',
    command: (provider) => (provider === 'claude' ? command : ''),
    installed: (candidate) => candidate === program,
    signedIn: async (provider, candidate) => {
      signInChecks.push({ provider, program: candidate });
      return 'signed-in';
    }
  });
  const answer = await engineModels.read();
  return { row: answer.engines.find((engine) => engine.provider === 'claude'), text: answer.text, signInChecks };
}

for (const { name, command, program } of [
  { name: 'a plain command', command: 'claude', program: 'claude' },
  { name: 'a command with flags', command: 'claude --model opus', program: 'claude' },
  { name: 'a double quoted Windows path', command: `"${WINDOWS_CLAUDE}" --model opus`, program: WINDOWS_CLAUDE },
  { name: 'a double quoted POSIX path', command: `"${POSIX_CLAUDE}" --model opus`, program: POSIX_CLAUDE },
  { name: 'a single quoted path', command: `'${POSIX_CLAUDE}'`, program: POSIX_CLAUDE }
]) {
  test(`${name} is installed, and the sign in check gets the same program`, async () => {
    const { row, text, signInChecks } = await readClaude(command, program);
    assert.equal(row.installed, true);
    assert.equal(row.signedIn, 'signed-in');
    assert.equal(row.command, command);
    assert.deepEqual(signInChecks, [{ provider: 'claude', program }]);
    assert.match(text, /Installed and signed in:\n- [^\n]*"provider": "claude"/);
  });
}

for (const { name, command } of [
  { name: 'a quote that never closes', command: `"${WINDOWS_CLAUDE}` },
  { name: 'an empty pair of quotes', command: '""' }
]) {
  test(`${name} is not installed, and no sign in check runs`, async () => {
    const { row, text, signInChecks } = await readClaude(command, WINDOWS_CLAUDE);
    assert.equal(row.installed, false);
    assert.equal(row.signedIn, 'unknown');
    assert.deepEqual(signInChecks, []);
    assert.match(text, /Not installed here: [^\n]*\("claude"\)/);
  });
}

test('with only a quoted Codex path configured, Codex is the one engine listed as installed', async () => {
  const signInChecks = [];
  const engineModels = createEngineModels({
    where: 'this computer',
    appVersion: '',
    command: (provider) => commandForExplicitProvider(provider, `"${WINDOWS_CODEX}" --sandbox read-only`),
    installed: (candidate) => candidate === WINDOWS_CODEX,
    signedIn: async (provider, candidate) => {
      signInChecks.push({ provider, program: candidate });
      return 'signed-in';
    }
  });
  const answer = await engineModels.read();
  const installed = answer.engines.filter((engine) => engine.installed).map((engine) => engine.provider);
  assert.deepEqual(installed, ['codex']);
  assert.deepEqual(signInChecks, [{ provider: 'codex', program: WINDOWS_CODEX }]);
});
