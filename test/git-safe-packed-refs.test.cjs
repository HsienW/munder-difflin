'use strict';

/** The app's git must leave the repository's real `packed-refs` to git: a stale copy put back loses branches (Windows). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const { safeGit } = loadTs('src/core/gitSafe.ts');
const { deleteBranchIfNothingAhead } = loadTs('src/main/git.ts');
const { HIVE_COMPACT_SCRIPT } = loadTs('src/shared/hiveCompact.ts');

const RUN_LIMIT_MS = 30_000;
const LOCK_WAIT_MS = 100;
/** A home of its own, for the app's git too: the person's settings could refuse a commit, or wait for a lock past the app's time limit. */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-packed-refs-home-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
fs.writeFileSync(path.join(home, '.gitconfig'), `[core]\n\tpackedRefsTimeout = ${LOCK_WAIT_MS}\n`);
Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home });
/** And no GIT_DIR or the like, which would move the fixture to another repository. */
const cleanEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
  GIT_CONFIG_NOSYSTEM: '1'
};

const gitIn = (cwd) => (...args) => execFileSync('git', [
  '-c', 'user.name=Fixture Author', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args
], { cwd, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: RUN_LIMIT_MS }).trim();

/** A repository whose refs are packed, in a folder with a space in its name. */
function repository(t, ...branches) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md packed refs ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  const git = gitIn(cwd);
  // The files format, whatever the machine's default is: reftable has no packed-refs.
  git('-c', 'init.defaultRefFormat=files', 'init', '-q', '--template=', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'one');
  for (const branch of branches) git('branch', branch);
  git('pack-refs', '--all');
  assert.ok(fs.existsSync(path.join(cwd, '.git', 'packed-refs')), 'the fixture has packed refs');
  return { root, cwd, git };
}

const branches = (git) => git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');

/** One app run, with `meanwhile` done by another program before git starts. */
async function appRun(cwd, args, meanwhile = () => {}, opts = {}) {
  const safe = await safeGit(cwd, args, opts);
  assert.equal(safe.ok, true, safe.error);
  try {
    meanwhile();
    const result = spawnSync(safe.program, safe.args, { cwd: safe.cwd, env: safe.env, encoding: 'utf8', timeout: RUN_LIMIT_MS });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await safe.done();
  }
}

test('a packed branch the app deletes stays deleted', async t => {
  const { cwd, git } = repository(t, 'agent/worker-1');
  const answer = await deleteBranchIfNothingAhead(cwd, path.join(cwd, 'worktrees', 'worker-1'), 'agent/worker-1', 'main');
  assert.deepEqual(answer, { ahead: 0, deleted: true });
  assert.deepEqual(branches(git), ['main']);
});

test('a read-only run keeps what another program packed meanwhile', async t => {
  const { cwd, git } = repository(t, 'old');
  await appRun(cwd, ['status', '--porcelain'], () => {
    git('commit', '-q', '--allow-empty', '-m', 'two');
    git('branch', 'feature-work');
    git('branch', '-D', 'old');
    git('pack-refs', '--all');
  });
  assert.deepEqual(branches(git), ['feature-work', 'main']);
  assert.equal(git('log', '-1', '--format=%s', 'main'), 'two');
});

test('the app deletes one branch while another program packs a new one', async t => {
  const { cwd, git } = repository(t, 'old');
  await appRun(cwd, ['branch', '-D', 'old'], () => { git('branch', 'new-work'); git('pack-refs', '--all'); });
  assert.deepEqual(branches(git), ['main', 'new-work']);
});

test('the same from a linked work tree', async t => {
  const { root, cwd, git } = repository(t, 'old');
  const linked = path.join(root, 'linked tree');
  git('worktree', 'add', '-q', linked, '-b', 'linked');
  git('pack-refs', '--all');
  await appRun(linked, ['branch', '-D', 'old'], () => { git('branch', 'new-work'); git('pack-refs', '--all'); });
  assert.deepEqual(branches(git), ['linked', 'main', 'new-work']);
});

test('the hive keeps its newest commits when gc packs its refs again', async t => {
  const { cwd, git } = repository(t);
  git('commit', '-q', '--allow-empty', '-m', 'newest');
  await appRun(cwd, ['-c', 'gc.packRefs=true', 'gc', '-q'], undefined, { hive: true });
  assert.equal(git('log', '-1', '--format=%s'), 'newest');
  assert.equal(fs.existsSync(path.join(cwd, '.git', 'refs', 'heads', 'main')), false, 'gc packed the branch');
});

test('the compact script puts no old refs back when its private folder cannot be removed', t => {
  const { root, cwd, git } = repository(t);
  fs.writeFileSync(path.join(cwd, 'gone.txt'), 'gone');
  git('add', 'gone.txt');
  git('commit', '-q', '-m', 'two');
  git('rm', '-q', 'gone.txt');
  git('commit', '-q', '-m', 'three');
  git('pack-refs', '--all');
  const script = path.join(cwd, 'bin', 'compact.cjs');
  fs.mkdirSync(path.dirname(script));
  fs.writeFileSync(script, HIVE_COMPACT_SCRIPT);
  // As the script ends: its private folder is held open, and another program packs a new branch.
  const preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const path = require('node:path');
    const { execFileSync } = require('node:child_process');
    const remove = fs.rmSync;
    fs.rmSync = (target, options) => {
      if (!path.basename(target).startsWith('md-git-')) return remove(target, options);
      console.log('private folder held');
      throw Object.assign(new Error('held'), { code: 'EBUSY' });
    };
    process.on('exit', () => {
      for (const args of [['branch', 'new-work'], ['pack-refs', '--all']]) execFileSync('git', args, { timeout: ${RUN_LIMIT_MS} });
    });
  `);
  const env = { ...cleanEnv, MD_GIT_PRIVATE_ROOT: path.join(root, 'private') };
  const result = spawnSync(process.execPath, ['-r', preload, script], { cwd, env, encoding: 'utf8', timeout: RUN_LIMIT_MS });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /gone\.txt/, 'the script made its report');
  assert.match(result.stdout, /private folder held/, 'the private folder stayed');
  assert.deepEqual(branches(git), ['main', 'new-work']);
});

test('packed-refs locked by another git: the app says the delete failed, and the branch is there', async t => {
  const { cwd, git } = repository(t, 'agent/worker-1');
  const lock = path.join(cwd, '.git', 'packed-refs.lock');
  fs.writeFileSync(lock, '');
  const answer = await deleteBranchIfNothingAhead(cwd, path.join(cwd, 'worktrees', 'worker-1'), 'agent/worker-1', 'main');
  assert.equal(answer.deleted, false);
  assert.match(answer.error, /packed-refs\.lock/);
  fs.rmSync(lock);
  assert.deepEqual(branches(git), ['agent/worker-1', 'main']);
});
