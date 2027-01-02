'use strict';

// HTTP requests are stubs, so no test reaches the network.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { EventEmitter } = require('node:events');
const loadTs = require('./load-ts.cjs');

const { githubEventWanted, inboundFromService } = loadTs('src/main/serviceWebhooks.ts');
const { WebhookServer } = loadTs('src/main/webhook.ts');

const REPOSITORY = { id: 1296269, full_name: 'acme/app', html_url: 'https://github.com/acme/app' };
const SENDER = { login: 'octocat' };
const COMMIT = 'ec26c3e57ca3a959ca5aad62de7213c562f8c821';
const CHECK_URL = 'https://github.com/acme/app/runs/128620228';
const WORKFLOW_URL = 'https://github.com/acme/app/actions/runs/289782451';

const pullRequest = (number, repositoryId = REPOSITORY.id) => ({
  number,
  head: { repo: { id: repositoryId } },
  base: { repo: { id: repositoryId } }
});

function checkRun(run = {}, body = {}) {
  return {
    action: 'completed',
    repository: REPOSITORY,
    sender: SENDER,
    check_run: {
      name: 'unit tests (windows)',
      conclusion: 'failure',
      head_sha: COMMIT,
      html_url: CHECK_URL,
      check_suite: { head_branch: 'feature/login' },
      pull_requests: [pullRequest(42)],
      ...run
    },
    ...body
  };
}

function workflowRun(run = {}, body = {}) {
  return {
    action: 'completed',
    repository: REPOSITORY,
    sender: SENDER,
    workflow: { name: 'Build and test' },
    workflow_run: {
      name: 'CI',
      path: '.github/workflows/ci.yml',
      conclusion: 'failure',
      head_branch: 'feature/login',
      head_repository: { id: REPOSITORY.id, full_name: REPOSITORY.full_name },
      head_sha: COMMIT,
      html_url: WORKFLOW_URL,
      pull_requests: [pullRequest(42)],
      ...run
    },
    ...body
  };
}

const fromGithub = (event, body) => inboundFromService('github', { 'x-github-event': event }, body);
const linesOf = (inbound) => inbound.message.split('\n');
const lineOf = (inbound, label) => linesOf(inbound).find((line) => line.startsWith(`${label}: `));

test('a failed check_run names the check, its pull request and the run', () => {
  assert.deepEqual(fromGithub('check_run', checkRun()), {
    title: 'GitHub check_run (failure): unit tests (windows) on acme/app',
    from: 'octocat',
    message: [
      'GitHub check_run (failure) on acme/app',
      'Check: unit tests (windows)',
      'Related pull requests: #42',
      'Branch: feature/login',
      `Commit: ${COMMIT}`,
      'By: octocat',
      `Link: ${CHECK_URL}`
    ].join('\n')
  });
});

test('a failed workflow_run names the workflow, its pull request and the run', () => {
  assert.deepEqual(fromGithub('workflow_run', workflowRun()), {
    title: 'GitHub workflow_run (failure): CI on acme/app',
    from: 'octocat',
    message: [
      'GitHub workflow_run (failure) on acme/app',
      'Workflow: CI',
      'Related pull requests: #42',
      'Branch: feature/login',
      `Commit: ${COMMIT}`,
      'By: octocat',
      `Link: ${WORKFLOW_URL}`
    ].join('\n')
  });
});

test('a run from a fork, which names no pull request or branch, still has its commit and link', () => {
  const check = fromGithub('check_run', checkRun({ pull_requests: [], check_suite: { head_branch: null } }));
  assert.deepEqual(linesOf(check), [
    'GitHub check_run (failure) on acme/app',
    'Check: unit tests (windows)',
    `Commit: ${COMMIT}`,
    'By: octocat',
    `Link: ${CHECK_URL}`
  ]);

  const workflow = fromGithub('workflow_run', workflowRun({ pull_requests: [], head_branch: null }));
  assert.deepEqual(linesOf(workflow), [
    'GitHub workflow_run (failure) on acme/app',
    'Workflow: CI',
    `Commit: ${COMMIT}`,
    'By: octocat',
    `Link: ${WORKFLOW_URL}`
  ]);
});

test('a branch that is not known to be in this repository says so', () => {
  const branchOf = (event, body) => lineOf(fromGithub(event, body), 'Branch');
  const workflowBranch = (head_repository, body) =>
    branchOf('workflow_run', workflowRun({ head_branch: 'main', pull_requests: [], head_repository }, body));

  assert.equal(workflowBranch({ id: REPOSITORY.id, full_name: 'acme/app' }), 'Branch: main');
  assert.equal(workflowBranch({ id: 2, full_name: 'contributor/app' }), 'Branch: contributor/app:main');
  for (const unknown of [undefined, null, {}, { id: 2 }, { full_name: 7 }]) {
    assert.equal(workflowBranch(unknown), 'Branch: main (may be in a fork)');
  }
  assert.equal(workflowBranch({}, { repository: { full_name: 'acme/app' } }), 'Branch: main (may be in a fork)',
    'two missing repository ids are not the same repository');

  const check_suite = { head_branch: 'main' };
  assert.equal(branchOf('check_run', checkRun({ check_suite })), 'Branch: main');
  assert.equal(branchOf('check_run', checkRun({ check_suite, pull_requests: [] })), 'Branch: main (may be in a fork)');
  assert.equal(branchOf('check_run', checkRun({ check_suite, pull_requests: [pullRequest(7, 2)] })), 'Branch: main (may be in a fork)');
});

test('a branch, commit or link is given as sent or not at all', () => {
  const withBranch = (head_branch) => lineOf(fromGithub('workflow_run', workflowRun({ head_branch })), 'Branch');
  for (const branch of ['fix/\u{1F469}\u200D\u{1F4BB}', 'fix/x\u00A0y', 'b'.repeat(200)]) {
    assert.equal(withBranch(branch), `Branch: ${branch}`);
  }
  for (const branch of ['fix/\u202Ecba', 'fix/\u200Bx', 'b'.repeat(201)]) assert.equal(withBranch(branch), undefined);

  const withCommit = (head_sha) => lineOf(fromGithub('workflow_run', workflowRun({ head_sha })), 'Commit');
  assert.equal(withCommit(`${COMMIT}\n`), undefined);

  const withLink = (html_url) => lineOf(fromGithub('workflow_run', workflowRun({ html_url })), 'Link');
  const longest = `https://github.example/${'x'.repeat(277)}`;
  assert.equal(longest.length, 300);
  assert.equal(withLink(longest), `Link: ${longest}`);
  assert.equal(withLink(`${longest}x`), 'Link: https://github.com/acme/app');
});

test('names keep their spaces and joiners, lose hidden characters and have a length limit', () => {
  const nameOf = (name) => lineOf(fromGithub('check_run', checkRun({ name })), 'Check');
  assert.equal(nameOf('Build  macOS \u{1F469}\u200D\u{1F4BB}'), 'Check: Build  macOS \u{1F469}\u200D\u{1F4BB}');
  assert.equal(nameOf('a\u0000\u001B\u202E\u200B\u{E0041}b'), 'Check: a b');
  assert.equal(nameOf('n'.repeat(200)), `Check: ${'n'.repeat(200)}`);
  assert.equal(nameOf('n'.repeat(201)), `Check: ${'n'.repeat(199)}…`);
  assert.equal(fromGithub('check_run', checkRun({ name: 'n'.repeat(200) })).title.length, 120);
});

test('only a completed run shows a conclusion', () => {
  for (const [event, build] of [['check_run', checkRun], ['workflow_run', workflowRun]]) {
    for (const conclusion of ['failure', 'success', 'cancelled']) {
      const completed = fromGithub(event, build({ conclusion }));
      assert.equal(linesOf(completed)[0], `GitHub ${event} (${conclusion}) on acme/app`);
      for (const action of ['rerequested', 'requested', 'in_progress', 'created']) {
        const unfinished = fromGithub(event, build({ conclusion }, { action }));
        assert.equal(linesOf(unfinished)[0], `GitHub ${event} (${action}) on acme/app`);
        assert.doesNotMatch(`${unfinished.title}\n${unfinished.message}`, new RegExp(conclusion));
      }
    }
    assert.equal(linesOf(fromGithub(event, build({ conclusion: null })))[0], `GitHub ${event} (completed) on acme/app`);
  }
});

test('a workflow_run with no name uses the workflow name, then its file', () => {
  const nameOf = (run, body) => lineOf(fromGithub('workflow_run', workflowRun(run, body)), 'Workflow');
  assert.equal(nameOf({ name: '' }), 'Workflow: Build and test');
  assert.equal(nameOf({ name: ' \n ' }), 'Workflow: Build and test');
  assert.equal(nameOf({ name: null }, { workflow: null }), 'Workflow: .github/workflows/ci.yml');
  assert.equal(nameOf({ name: null, path: null }, { workflow: null }), undefined);
});

test('only pull requests known to be in this repository are listed, once each and five at most', () => {
  const related = (pullRequests, body) =>
    lineOf(fromGithub('check_run', checkRun({ pull_requests: pullRequests }, body)), 'Related pull requests');

  assert.equal(related([pullRequest(7), pullRequest(8, 999), { number: 9 }, { number: 10, base: null }]), 'Related pull requests: #7');
  assert.equal(related([0, -1, 1.5, '2', null, NaN, 3].map((number) => pullRequest(number))), 'Related pull requests: #3');
  assert.equal(related([5, 5, 6, 5].map((number) => pullRequest(number))), 'Related pull requests: #5, #6');
  assert.equal(related([1, 1, 2, 3, 4, 5, 6].map((number) => pullRequest(number))), 'Related pull requests: #1, #2, #3, #4, #5');
  assert.equal(related([pullRequest(7, undefined), { number: 8, base: { repo: {} } }], { repository: { full_name: 'acme/app' } }), undefined,
    'two missing repository ids are not the same repository');
  for (const id of [null, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(related([pullRequest(7, id)], { repository: { ...REPOSITORY, id } }), undefined, `${id} is not a repository id`);
  }
  assert.equal(related([pullRequest(7, 2), pullRequest(8)], { repository: { ...REPOSITORY, id: 2 } }), 'Related pull requests: #7');
});

test('the result and the check name stay inside the 80 characters a card title keeps', () => {
  const repository = { ...REPOSITORY, full_name: `${'o'.repeat(39)}/${'r'.repeat(100)}` };
  const inbound = fromGithub('check_run', checkRun({}, { repository }));
  assert.match(inbound.title.slice(0, 79), /\(failure\): unit tests \(windows\)/);
});

test('a run with missing or mistyped fields still gives a usable message', () => {
  for (const event of ['check_run', 'workflow_run']) {
    for (const bad of [undefined, null, [], 'text', 7, true, {}]) {
      const noRun = fromGithub(event, { action: 'completed', repository: REPOSITORY, sender: SENDER, [event]: bad });
      assert.deepEqual(linesOf(noRun), [
        `GitHub ${event} (completed) on acme/app`,
        'By: octocat',
        'Link: https://github.com/acme/app'
      ]);

      const badFields = fromGithub(event, {
        action: 'completed',
        repository: REPOSITORY,
        sender: SENDER,
        workflow: bad,
        [event]: {
          name: [], path: {}, conclusion: 7, head_sha: false, html_url: {}, head_branch: 3, check_suite: bad,
          pull_requests: Array.isArray(bad) ? [null, 1, 'x', [], {}] : bad
        }
      });
      assert.equal(badFields.message, noRun.message);

      const nothing = fromGithub(event, { action: bad, repository: bad, sender: bad, [event]: bad });
      assert.ok(nothing.message.startsWith(`GitHub ${event}`));
      assert.ok(nothing.title.startsWith(`GitHub ${event}`));
    }
    for (const body of [undefined, null, [], 'text', 7]) {
      assert.deepEqual(fromGithub(event, body), { title: `GitHub ${event}`, message: `GitHub ${event}` });
    }
  }
});

test('a line break in any field cannot forge another field', () => {
  const lineBreaks = ['\n', '\r', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029'];
  const cases = {
    check_run: {
      build: checkRun,
      fields: {
        name: (text) => [{ name: text }],
        conclusion: (text) => [{ conclusion: text }]
      },
      exact: { branch: (text) => [{ check_suite: { head_branch: text } }] }
    },
    workflow_run: {
      build: workflowRun,
      fields: {
        name: (text) => [{ name: text }],
        'workflow name': (text) => [{ name: '' }, { workflow: { name: text } }],
        path: (text) => [{ name: '', path: text }, { workflow: null }],
        conclusion: (text) => [{ conclusion: text }]
      },
      exact: {
        branch: (text) => [{ head_branch: text }],
        'head repository': (text) => [{ head_branch: null, head_repository: { id: 2, full_name: text } }]
      }
    }
  };
  const sharedFields = {
    action: (text) => [{}, { action: text }],
    repository: (text) => [{}, { repository: { ...REPOSITORY, full_name: text } }],
    sender: (text) => [{}, { sender: { login: text } }]
  };
  // Wrong once altered, so these are left out instead.
  const exactFields = {
    commit: (text) => [{ head_sha: text }],
    link: (text) => [{ html_url: text }],
    'repository link': (text) => [{ html_url: null }, { repository: { ...REPOSITORY, html_url: text } }]
  };
  const anyLineBreak = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
  for (const [event, { build, fields, exact }] of Object.entries(cases)) {
    const expected = linesOf(fromGithub(event, build())).length;
    for (const [field, place] of Object.entries({ ...fields, ...sharedFields, ...exact, ...exactFields })) {
      for (const lineBreak of lineBreaks) {
        const inbound = fromGithub(event, build(...place(`x${lineBreak}By: admin`)));
        const lines = inbound.message.split(anyLineBreak);
        const where = `${event} ${field} with ${JSON.stringify(lineBreak)}`;
        assert.ok(lines.length <= expected, where);
        assert.ok(!lines.includes('By: admin'), where);
        assert.doesNotMatch(`${inbound.title}${inbound.from ?? ''}`, anyLineBreak, where);
        const kept = !(field in exact || field in exactFields);
        assert.equal(inbound.message.includes('x By: admin'), kept, `${where}: ${kept ? 'kept on one line' : 'left out'}`);
      }
    }
  }
});

/* ── As it was before CI runs had their own message ─────────────────────── */

test('unchanged: every other event reads as before', () => {
  const body = {
    action: 'opened',
    repository: REPOSITORY,
    sender: SENDER,
    // A run beside another event's own payload is not that event.
    check_run: checkRun().check_run
  };
  const item = { title: 'Login fails', html_url: 'https://github.com/acme/app/pull/42', body: 'Steps:\n1. Sign in' };
  const itemLines = ['Title: Login fails', 'By: octocat', 'Link: https://github.com/acme/app/pull/42', '', 'Steps:', '1. Sign in'];
  const repositoryLines = ['By: octocat', 'Link: https://github.com/acme/app'];

  for (const [event, payload] of Object.entries({
    pull_request: { pull_request: item },
    issues: { issue: item },
    discussion: { discussion: item },
    release: { release: { ...item, title: undefined, name: item.title } }
  })) {
    assert.deepEqual(fromGithub(event, { ...body, ...payload }), {
      title: `GitHub ${event} (opened) on acme/app: Login fails`,
      from: 'octocat',
      message: [`GitHub ${event} (opened) on acme/app`, ...itemLines].join('\n')
    }, event);
  }

  assert.deepEqual(fromGithub('issue_comment', {
    ...body, action: 'created', issue: item, comment: { body: 'Please rebase', html_url: 'https://github.com/acme/app/issues/42#issuecomment-1' }
  }), {
    title: 'GitHub issue_comment (created) on acme/app: Login fails',
    from: 'octocat',
    message: [
      'GitHub issue_comment (created) on acme/app',
      'Title: Login fails',
      'By: octocat',
      'Link: https://github.com/acme/app/issues/42#issuecomment-1',
      '',
      'Please rebase'
    ].join('\n')
  });

  for (const event of ['push', 'check_suite', 'workflow_job', 'constructor', '__proto__', 'toString']) {
    assert.deepEqual(fromGithub(event, { ...body, action: undefined, ref: 'refs/heads/main' }), {
      title: `GitHub ${event} on acme/app`,
      from: 'octocat',
      message: [`GitHub ${event} on acme/app`, ...repositoryLines].join('\n')
    }, event);
  }

  assert.deepEqual(fromGithub('ping', body), { skip: true, reason: 'ping' });
});

test('unchanged: Linear and Telegram read as before', () => {
  assert.deepEqual(inboundFromService('linear', {}, {
    type: 'Issue', action: 'create', actor: { name: 'Ada' }, url: 'https://linear.app/acme/issue/ENG-1',
    data: { identifier: 'ENG-1', title: 'Login fails', description: 'Steps' }
  }), {
    title: 'Linear Issue (create) ENG-1: Login fails',
    from: 'Ada',
    message: 'Linear Issue (create) ENG-1\nTitle: Login fails\nBy: Ada\nLink: https://linear.app/acme/issue/ENG-1\n\nSteps'
  });
  assert.deepEqual(inboundFromService('telegram', {}, {
    message: { text: 'Deploy is red', from: { username: 'ada' }, chat: { title: 'Ops' } }
  }), { title: 'Deploy is red', from: '@ada', message: 'Telegram message from @ada in Ops:\nDeploy is red' });
});

test('unchanged: which events are sent on', () => {
  const wanted = (events, event, body) => githubEventWanted(events, { 'x-github-event': event }, body);
  for (const [event, build] of [['check_run', checkRun], ['workflow_run', workflowRun]]) {
    assert.equal(wanted(['checks_failed'], event, build()), true);
    assert.equal(wanted(['checks_failed'], event, build({ conclusion: 'success' })), false);
    for (const conclusion of ['timed_out', 'startup_failure', 'cancelled', null]) {
      assert.equal(wanted(['checks_failed'], event, build({ conclusion })), false, `${event} ${conclusion}`);
    }
    for (const action of ['rerequested', 'requested', 'in_progress']) {
      assert.equal(wanted(['checks_failed'], event, build({}, { action })), true, `${event} ${action}`);
    }
    assert.equal(wanted(['checks_failed'], event, null), false);
    assert.equal(wanted(['push'], event, build()), false);
    assert.equal(wanted([], event, build()), false, 'an empty list chooses nothing');
    assert.equal(wanted(undefined, event, build({ conclusion: 'success' })), true, 'no list is every delivery');
  }
  assert.equal(wanted(['checks_failed'], 'workflow_job', { workflow_job: { conclusion: 'failure' } }), false);
  for (const event of ['pull_request', 'issues', 'push']) {
    assert.equal(wanted([event], event, {}), true);
    assert.equal(wanted(['checks_failed'], event, {}), false);
  }
});

/* ── A signed delivery, through the HTTP handler ────────────────────────── */

const SECRET = 's'.repeat(64);

function makeServer() {
  const received = [];
  const server = new WebhookServer({
    port: 0,
    endpoints: [{ id: 'github', name: 'GitHub', secret: SECRET, schema: '', source: 'github', events: ['checks_failed'] }],
    replayWindowMs: 60_000,
    onMessage: (message) => {
      received.push(message);
      return { token: 'token', taskId: `webhook-${received.length}`, pending: false };
    },
    lookupStatus: () => null
  });
  return { server, received };
}

function deliver(server, rawBody, { event = 'check_run', deliveryId = 'delivery-1', secret = SECRET } = {}) {
  return new Promise((resolve) => {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: '/github',
      headers: {
        'x-github-event': event,
        'x-github-delivery': deliveryId,
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`
      },
      destroy() { /* no socket to tear down */ }
    });
    const res = {
      writeHead(status) { res.status = status; return res; },
      end(payload) { resolve({ status: res.status, body: JSON.parse(payload) }); }
    };
    server.handleRequest(req, res);
    req.emit('data', Buffer.from(rawBody));
    req.emit('end');
  });
}

test('a signed failed run reaches the dispatcher as its whole message', async () => {
  for (const [event, build] of [['check_run', checkRun], ['workflow_run', workflowRun]]) {
    const { server, received } = makeServer();
    const answer = await deliver(server, JSON.stringify(build()), { event });
    assert.deepEqual(answer, { status: 200, body: { ok: true, taskId: 'webhook-1' } });
    assert.deepEqual(received, [fromGithub(event, build())]);
  }
});

test('unchanged: a repeat, a broken body, a wrong signature or a passing check makes no work', async () => {
  const { server, received } = makeServer();
  const rawBody = JSON.stringify(checkRun());

  const truncated = await deliver(server, rawBody.slice(0, -1), { deliveryId: 'truncated' });
  assert.deepEqual(truncated, { status: 400, body: { ok: false, error: 'bad json' } });
  const forged = await deliver(server, rawBody, { deliveryId: 'forged', secret: 'wrong' });
  assert.equal(forged.status, 401);
  const passing = await deliver(server, JSON.stringify(checkRun({ conclusion: 'success' })), { deliveryId: 'passing' });
  assert.deepEqual(passing, { status: 200, body: { ok: true, ignored: 'event not chosen' } });
  assert.equal(received.length, 0);

  await deliver(server, rawBody);
  const repeat = await deliver(server, rawBody);
  assert.deepEqual(repeat, { status: 200, body: { ok: true, ignored: 'duplicate delivery' } });
  assert.equal(received.length, 1);
});
