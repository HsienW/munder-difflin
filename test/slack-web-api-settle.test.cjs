'use strict';

/**
 * Every Slack Web API call must SETTLE, however the reply goes wrong.
 *
 * The bug it prevents: postSlackReply, postSlackDm (src/main/slack.ts) and the
 * poller's slackApi (src/main/slackPoller.ts) read the reply with only
 * `res.on('end')` and `req.on('error')`. Once a response has started, node
 * reports a cut connection on the RESPONSE (`aborted`, `error`, `close`), never
 * on the request, and a socket that is already closed never times out. So a
 * reply that Slack, or a proxy in the way, cut off mid body reached no handler
 * and the promise stayed pending for good:
 *
 *   - pollSlackDoneTasks (src/main/index.ts) sets slackDonePolling = true,
 *     awaits postSlackReply and resets the flag only in its finally: one cut
 *     reply stopped every later done summary for the life of the process;
 *   - the loopback /reply handler awaited it and never answered the agent;
 *   - a poller sweep awaited slackApi, so `sweeping` stayed true and the next
 *     sweep was never armed. slackApi had no socket timeout at all, so a
 *     plain stall did the same.
 *
 * All three now go through requestSlackWebApi (src/main/slackHttp.ts), which
 * settles once on every path. These tests drive the REAL clients against a
 * fake Slack that writes exact bytes: a raw TCP server reached by pointing
 * `https.request` at plain `http.request`, so each failure is precise and no
 * certificate is needed. The fake picks its behaviour from the bearer token,
 * so every scenario can run at once and the suite waits on one timeout only.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const loadTs = require('./load-ts.cjs');

const { postSlackReply, postSlackDm, setSlackPostSink } = loadTs('src/main/slack.ts');
const { slackApi } = loadTs('src/main/slackPoller.ts');
const {
  requestSlackWebApi, parseSlackReply, replyString,
  SLACK_API_TIMEOUT_MS, SLACK_REPLY_CUT_OFF, SLACK_REPLY_TIMED_OUT
} = loadTs('src/main/slackHttp.ts');

// A cut-off reply must settle by itself, well before the socket timeout could
// have done it; a quiet one must settle on that timeout, with room to spare.
const CUT_OFF_DEADLINE_MS = 5_000;
const QUIET_GRACE_MS = 8_000;
const FAKE_SLACK_START_TIMEOUT_MS = 5_000;
const SHORT_TIMEOUT_MS = 300;
const TEST_TOKEN_PREFIX = 'xoxb-test-';
const TEST_USER_ID = 'U0123ABCD';
const TEST_SCOPES = ['chat:write', 'channels:history'];
const SUCCESS_BODY = '{"ok":true,"channel":"D0123ABCD","ts":"1700000000.000100"}';
const partialSuccessBody = SUCCESS_BODY.slice(0, Math.ceil(SUCCESS_BODY.length / 2));

assert.ok(CUT_OFF_DEADLINE_MS < SLACK_API_TIMEOUT_MS,
  'the cut-off deadline must be shorter than the socket timeout, or it cannot tell the two apart');

// ─── the fake Slack ──────────────────────────────────────────────────────────

/** One HTTP/1.1 response head. `declaredLength` may promise more than is sent. */
function httpHead({ status = 200, reason = 'OK', declaredLength, extraHeaders = {} }) {
  // `connection: close`: every request gets its own connection, so a scenario
  // never answers on a socket an earlier scenario already hung up.
  const lines = [`HTTP/1.1 ${status} ${reason}`, 'connection: close', 'content-type: application/json', `x-oauth-scopes: ${TEST_SCOPES.join(', ')}`];
  if (declaredLength !== undefined) lines.push(`content-length: ${declaredLength}`);
  for (const [name, value] of Object.entries(extraHeaders)) lines.push(`${name}: ${value}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

const answerWith = (body, headOptions = {}) => (socket) =>
  socket.end(httpHead({ declaredLength: Buffer.byteLength(body), ...headOptions }) + body);

/** What the fake does with a request, keyed by the scenario named in its token.
 *  `outcome` says what every client must make of it. */
const FAKE_SLACK_SCENARIOS = Object.freeze({
  success: { outcome: 'success', reply: answerWith(SUCCESS_BODY) },
  rateLimited: { outcome: 'rateLimited', reply: answerWith('{"ok":false,"error":"ratelimited"}', { status: 429, reason: 'Too Many Requests', extraHeaders: { 'retry-after': '7' } }) },
  // The connection goes before any reply: the request itself reports it.
  closedBeforeReply: { outcome: 'cutOff', reply: (socket) => socket.destroy() },
  // A reply starts, then the connection closes: the case that hung.
  closedAfterHead: { outcome: 'cutOff', reply: (socket) => socket.end(httpHead({ declaredLength: Buffer.byteLength(SUCCESS_BODY) })) },
  closedMidBody: { outcome: 'cutOff', reply: (socket) => socket.end(httpHead({ declaredLength: Buffer.byteLength(SUCCESS_BODY) }) + partialSuccessBody) },
  closedMidChunk: {
    outcome: 'cutOff',
    reply: (socket) => socket.end(httpHead({ extraHeaders: { 'transfer-encoding': 'chunked' } }) +
      `${Buffer.byteLength(SUCCESS_BODY).toString(16)}\r\n${partialSuccessBody}`),
  },
  resetMidBody: {
    outcome: 'cutOff',
    reply: (socket) => {
      socket.write(httpHead({ declaredLength: Buffer.byteLength(SUCCESS_BODY) }) + partialSuccessBody);
      setImmediate(() => (typeof socket.resetAndDestroy === 'function' ? socket.resetAndDestroy() : socket.destroy()));
    },
  },
  // Nothing more arrives and the connection stays open: only a timeout ends it.
  quietBeforeReply: { outcome: 'quiet', reply: () => {} },
  quietMidBody: { outcome: 'quiet', reply: (socket) => socket.write(httpHead({ declaredLength: Buffer.byteLength(SUCCESS_BODY) }) + partialSuccessBody) },
  // A whole reply that is still not a Slack success.
  unclosedJson: { outcome: 'unreadable', reply: answerWith(partialSuccessBody) },
  emptyBody: { outcome: 'unreadable', reply: answerWith('') },
  jsonNull: { outcome: 'unreadable', reply: answerWith('null') },
  jsonArray: { outcome: 'unreadable', reply: answerWith('[]') },
  jsonString: { outcome: 'unreadable', reply: answerWith('"ok"') },
  okNotTrue: { outcome: 'notSuccess', reply: answerWith('{"ok":"true"}') },
  okMissing: { outcome: 'notSuccess', reply: answerWith('{}') },
});

const tokenFor = (scenarioName) => `${TEST_TOKEN_PREFIX}${scenarioName}`;
const scenarioNamesWith = (outcome) => Object.keys(FAKE_SLACK_SCENARIOS).filter((name) => FAKE_SLACK_SCENARIOS[name].outcome === outcome);

/** Requests the fake received, by scenario name ('unknown' for a stray one). */
const receivedRequests = new Map();
const liveSockets = new Set();

function readScenarioName(requestHead) {
  const match = /^authorization:\s*Bearer\s+(\S+)\s*$/im.exec(requestHead);
  const token = match ? match[1] : '';
  const name = token.startsWith(TEST_TOKEN_PREFIX) ? token.slice(TEST_TOKEN_PREFIX.length) : '';
  return Object.prototype.hasOwnProperty.call(FAKE_SLACK_SCENARIOS, name) ? name : 'unknown';
}

function startFakeSlack() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      liveSockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => liveSockets.delete(socket));
      let received = '';
      const onData = (chunk) => {
        received += chunk.toString('latin1');
        if (!received.includes('\r\n\r\n')) return; // the request head is not complete yet
        socket.off('data', onData);
        const scenarioName = readScenarioName(received);
        receivedRequests.set(scenarioName, (receivedRequests.get(scenarioName) ?? 0) + 1);
        if (scenarioName === 'unknown') { socket.destroy(); return; }
        FAKE_SLACK_SCENARIOS[scenarioName].reply(socket);
      };
      socket.on('data', onData);
    });
    const startTimer = setTimeout(() => {
      server.close();
      reject(new Error(`the fake Slack did not start listening within ${FAKE_SLACK_START_TIMEOUT_MS}ms`));
    }, FAKE_SLACK_START_TIMEOUT_MS);
    server.once('error', (error) => { clearTimeout(startTimer); reject(error); });
    server.listen(0, '127.0.0.1', () => { clearTimeout(startTimer); resolve(server); });
  });
}

// Point every https request at the fake over plain http. The clients reach
// `request` through the module object at call time, so this redirects the real
// code with its options intact; nothing leaves the machine.
const realHttpsRequest = https.request;
let fakeSlack = null;
const unhandledRejections = [];
const recordUnhandledRejection = (reason) => unhandledRejections.push(reason);

test.before(async () => {
  fakeSlack = await startFakeSlack();
  https.request = function routeToFakeSlack(options, callback) {
    // agent:false: no pooled keep-alive socket is reused across scenarios.
    return http.request({ ...options, hostname: '127.0.0.1', port: fakeSlack.address().port, agent: false }, callback);
  };
  process.on('unhandledRejection', recordUnhandledRejection);
});

test.after(() => {
  https.request = realHttpsRequest;
  process.off('unhandledRejection', recordUnhandledRejection);
  setSlackPostSink(null);
  for (const liveSocket of [...liveSockets]) { try { liveSocket.destroy(); } catch { /* already gone */ } }
  try { fakeSlack?.close(); } catch { /* already closed */ }
});

/** The promise's own outcome, or a rejection naming `what` after `timeoutMs`.
 *  A rejection of the promise stays a rejection; the timer never outlives it. */
async function withDeadline(promise, timeoutMs, what) {
  let deadlineTimer;
  const deadline = new Promise((_, reject) => {
    deadlineTimer = setTimeout(() => reject(new Error(`${what} was still pending after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(deadlineTimer);
  }
}

// ─── the three clients, judged the same way ──────────────────────────────────

const SLACK_CLIENTS = Object.freeze([
  { name: 'postSlackReply', call: (token) => postSlackReply({ botToken: token, channel: 'C0123ABCD', thread_ts: '1700000000.000100', text: 'done' }) },
  { name: 'postSlackDm', call: (token) => postSlackDm({ botToken: token, user: TEST_USER_ID, text: 'done' }) },
  { name: 'slackApi', call: (token) => slackApi('conversations.history', token, { channel: 'C0123ABCD', limit: 1 }) },
]);

function assertFailureWithReason(result, label) {
  assert.ok(result && typeof result === 'object', `${label}: must resolve an object, got ${JSON.stringify(result)}`);
  assert.equal(result.ok, false, `${label}: must be ok:false, got ${JSON.stringify(result)}`);
  assert.equal(typeof result.error, 'string', `${label}: must say why, got ${JSON.stringify(result)}`);
  assert.notEqual(result.error.trim(), '', `${label}: the reason must not be blank`);
}

/** Run every client against every named scenario at once, each under the
 *  deadline, and hand back the results by label. */
async function runClients(scenarioNames, deadlineMs) {
  const runs = [];
  for (const scenarioName of scenarioNames) {
    for (const client of SLACK_CLIENTS) {
      const label = `${client.name} / ${scenarioName}`;
      runs.push(withDeadline(client.call(tokenFor(scenarioName)), deadlineMs, label).then((result) => ({ label, scenarioName, client, result })));
    }
  }
  return Promise.all(runs);
}

test('control: every client succeeds against a Slack that answers in full', async () => {
  const outcomes = await runClients(['success'], CUT_OFF_DEADLINE_MS);
  for (const { label, client, result } of outcomes) {
    assert.equal(result.ok, true, `${label}: must be ok:true, got ${JSON.stringify(result)}`);
    if (client.name === 'postSlackDm') {
      assert.equal(result.channel, 'D0123ABCD', `${label}: must hand back the DM channel`);
      assert.equal(result.ts, '1700000000.000100', `${label}: must hand back the message ts`);
    }
    if (client.name === 'slackApi') assert.deepEqual(result.scopes, TEST_SCOPES, `${label}: must read the token scopes`);
  }
});

test('every client SETTLES ok:false with a reason, at once, when the connection is cut', async () => {
  const scenarioNames = scenarioNamesWith('cutOff');
  const outcomes = await runClients(scenarioNames, CUT_OFF_DEADLINE_MS);
  for (const { label, result } of outcomes) assertFailureWithReason(result, label);
  for (const scenarioName of scenarioNames) {
    assert.equal(receivedRequests.get(scenarioName), SLACK_CLIENTS.length, `${scenarioName}: each client must send exactly one request`);
  }
});

test('every client SETTLES ok:false on the socket timeout when Slack goes quiet', async () => {
  const outcomes = await runClients(scenarioNamesWith('quiet'), SLACK_API_TIMEOUT_MS + QUIET_GRACE_MS);
  for (const { label, result } of outcomes) {
    assertFailureWithReason(result, label);
    assert.equal(result.error, SLACK_REPLY_TIMED_OUT, `${label}: a quiet socket must end on the timeout`);
  }
});

test('a whole reply that is not a Slack success is ok:false, and an unreadable one says so', async () => {
  const unreadable = await runClients(scenarioNamesWith('unreadable'), CUT_OFF_DEADLINE_MS);
  for (const { label, result } of unreadable) {
    assertFailureWithReason(result, label);
    assert.equal(result.error, 'bad response from Slack', `${label}: an unreadable reply must be named as one`);
  }
  for (const { label, result } of await runClients(scenarioNamesWith('notSuccess'), CUT_OFF_DEADLINE_MS)) {
    assert.equal(result.ok, false, `${label}: only ok === true is a success, got ${JSON.stringify(result)}`);
  }
});

test('slackApi still reports a rate limit with its retry delay', async () => {
  const result = await withDeadline(slackApi('conversations.history', tokenFor('rateLimited'), { channel: 'C0123ABCD' }), CUT_OFF_DEADLINE_MS, 'the rate-limited call');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ratelimited');
  assert.equal(result.status, 429);
  assert.equal(result.retryAfterMs, 7_000, 'retry-after: 7 is seven seconds');
});

test('a token that cannot be sent as a header fails the call, it does not throw', async () => {
  // node refuses a header value holding a line break synchronously, inside
  // httpsRequest; that must come back as an ordinary failure.
  const requestsBefore = [...receivedRequests.values()].reduce((sum, count) => sum + count, 0);
  for (const client of SLACK_CLIENTS) {
    const result = await withDeadline(client.call(`${tokenFor('success')}\r\nx-injected: 1`), CUT_OFF_DEADLINE_MS, `${client.name} with a bad token`);
    assertFailureWithReason(result, `${client.name} with a bad token`);
  }
  const requestsAfter = [...receivedRequests.values()].reduce((sum, count) => sum + count, 0);
  assert.equal(requestsAfter, requestsBefore, 'a refused header must not reach the network');
});

test('a cut-off reply is still written to the post ledger, once, as a failure', async () => {
  const records = [];
  setSlackPostSink((record) => records.push(record));
  try {
    const result = await withDeadline(postSlackReply({ botToken: tokenFor('closedMidBody'), channel: 'C0123ABCD', thread_ts: '1700000000.000100', text: 'done' }),
      CUT_OFF_DEADLINE_MS, 'the ledgered post');
    assertFailureWithReason(result, 'the ledgered post');
  } finally {
    setSlackPostSink(null);
  }
  assert.equal(records.length, 1, 'exactly one ledger record per post');
  assert.equal(records[0].ok, false);
  assert.equal(typeof records[0].error, 'string', 'the ledger keeps the reason');
  assert.notEqual(records[0].error.trim(), '', 'the ledger keeps the reason');
});

// ─── requestSlackWebApi and parseSlackReply directly ─────────────────────────

const webApiRequest = (scenarioName, overrides = {}) => ({
  apiMethod: 'chat.postMessage', token: tokenFor(scenarioName), contentType: 'application/json; charset=utf-8', payload: '{}', ...overrides,
});

test('requestSlackWebApi rejects a cut-off reply with its reason and resolves only a whole one', async () => {
  const whole = await withDeadline(requestSlackWebApi(webApiRequest('success')), CUT_OFF_DEADLINE_MS, 'the whole reply');
  assert.equal(whole.status, 200);
  assert.equal(whole.body.toString('utf8'), SUCCESS_BODY);
  for (const scenarioName of ['closedAfterHead', 'closedMidBody', 'closedMidChunk']) {
    await assert.rejects(withDeadline(requestSlackWebApi(webApiRequest(scenarioName)), CUT_OFF_DEADLINE_MS, scenarioName),
      (error) => error instanceof Error && error.message !== '' && !/pending after/.test(error.message),
      `${scenarioName}: must reject with why, not hang`);
  }
  await assert.rejects(requestSlackWebApi(webApiRequest('closedMidBody')), { message: SLACK_REPLY_CUT_OFF });
});

test('requestSlackWebApi honours a usable timeout and ignores an unusable one', async () => {
  const started = Date.now();
  await assert.rejects(withDeadline(requestSlackWebApi(webApiRequest('quietBeforeReply', { timeoutMs: SHORT_TIMEOUT_MS })), CUT_OFF_DEADLINE_MS, 'the short timeout'),
    { message: SLACK_REPLY_TIMED_OUT });
  assert.ok(Date.now() - started < CUT_OFF_DEADLINE_MS, 'a short timeout must apply, not the default');
  // Negative, zero, NaN, Infinity and non-numbers fall back to the default
  // instead of throwing inside the request (setTimeout refuses most of them).
  for (const timeoutMs of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, '5', null]) {
    const reply = await withDeadline(requestSlackWebApi(webApiRequest('success', { timeoutMs })), CUT_OFF_DEADLINE_MS, `timeoutMs ${String(timeoutMs)}`);
    assert.equal(reply.status, 200, `timeoutMs ${String(timeoutMs)}: the call must still be made`);
  }
});

test('parseSlackReply accepts only a JSON object', () => {
  const cases = [
    [SUCCESS_BODY, true],
    ['{}', true],
    [partialSuccessBody, false],
    ['', false],
    ['   ', false],
    ['null', false],
    ['[]', false],
    ['"ok"', false],
    ['42', false],
    ['true', false],
  ];
  for (const [body, isObject] of cases) {
    const parsed = parseSlackReply(Buffer.from(body, 'utf8'));
    assert.equal(parsed !== null, isObject, `${JSON.stringify(body)} → ${JSON.stringify(parsed)}`);
  }
  assert.equal(replyString({ error: 'channel_not_found' }, 'error'), 'channel_not_found');
  for (const value of [undefined, null, 1, true, {}, []]) {
    assert.equal(replyString({ error: value }, 'error'), undefined, `a ${JSON.stringify(value)} error is not a reason`);
  }
});

test('no call left a rejection unhandled', () => {
  assert.deepEqual(unhandledRejections.map(String), []);
});
