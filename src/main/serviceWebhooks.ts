/**
 * GitHub, Linear and Telegram calling a webhook endpoint (0.5.3, the settings
 * redesign; founder 24 Sep 2026: Integrations are "telegram, Linear, Github
 * and an empty webhook config ... triggers the agents whenever an api call
 * comes in").
 *
 * None of the three can send our `x-md-webhook-secret` header or post our
 * `{ message }` body. Each proves itself its own way, with the secret the
 * person pasted into the service:
 *
 *   github    `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>`
 *   linear    `Linear-Signature: <hex HMAC-SHA256 of the raw body>`
 *   telegram  `X-Telegram-Bot-Api-Secret-Token: <the secret itself>`, set by
 *             setWebhook's secret_token
 *
 * and posts its own event, which is turned here into the one message an
 * agent reads. Everything is constant time and length guarded; the secret
 * never leaves this file. Pure apart from node:crypto, so a test can drive it
 * with real signatures.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { GithubWebhookEvent } from '../shared/triggers';
import type { WebhookSource } from '../shared/triggers';

export type ServiceSource = Exclude<WebhookSource, 'custom'>;

export function isServiceSource(s: unknown): s is ServiceSource {
  return s === 'github' || s === 'linear' || s === 'telegram';
}

const SIGNATURE_HEADER: Record<ServiceSource, string> = {
  github: 'x-hub-signature-256',
  linear: 'linear-signature',
  telegram: 'x-telegram-bot-api-secret-token'
};

function header(headers: IncomingHttpHeaders, name: string): string | null {
  const v = headers[name];
  return typeof v === 'string' && v ? v : null;
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/** Is the service's signature header there at all? Checked before the body
 *  is read, so a caller with nothing to prove never makes us buffer. */
export function hasServiceSignature(source: ServiceSource, headers: IncomingHttpHeaders): boolean {
  return header(headers, SIGNATURE_HEADER[source]) !== null;
}

/** Does the signature match this endpoint's secret for this exact body? */
export function verifyServiceSignature(source: ServiceSource, headers: IncomingHttpHeaders, rawBody: Buffer, secret: string): boolean {
  const got = header(headers, SIGNATURE_HEADER[source]);
  if (!got || !secret) return false;
  if (source === 'telegram') return sameText(got, secret);
  const mac = createHmac('sha256', secret).update(rawBody).digest('hex');
  return sameText(got.trim().toLowerCase(), source === 'github' ? `sha256=${mac}` : mac);
}

/** What one service event becomes. `skip` is an event with nothing for an
 *  agent (GitHub's ping, a Telegram update with no text): answered 200 so the
 *  service does not retry, and nothing is sent anywhere. */
export type ServiceInbound =
  | { skip: true; reason: string }
  | { skip?: false; message: string; title: string; from?: string };

const EXCERPT = 1500;
const cut = (s: unknown, n = EXCERPT): string => {
  const t = typeof s === 'string' ? s.trim() : '';
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const objs = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map((item) => obj(item)) : []);

const RUN_TEXT = 200;
const RUN_URL = 300;
const MAX_RUN_PULL_REQUESTS = 5;

/** Outside text on one line, so it cannot forge another field. Joiners stay: emoji and some scripts need them. */
const oneLine = (s: unknown, n = RUN_TEXT): string =>
  cut(typeof s === 'string' ? s.replace(/(?:(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}])+/gu, ' ') : '', n);

/** A value that is wrong once altered (a branch, a commit, a link): as sent, or nothing. */
const exact = (s: unknown, n = RUN_TEXT): string => (oneLine(s, n) === s ? s : '');

/** How each GitHub event that reports a CI run names it. Wording only: githubEventWanted decides what is sent on. */
const GITHUB_RUN_READERS = {
  check_run: (run: Record<string, unknown>) => ({
    label: 'Check',
    names: [run.name],
    branch: obj(run.check_suite).head_branch,
    headRepository: obj(obj(objs(run.pull_requests)[0]?.head).repo)
  }),
  workflow_run: (run: Record<string, unknown>, body: Record<string, unknown>) => ({
    label: 'Workflow',
    names: [run.name, obj(body.workflow).name, run.path],
    branch: run.head_branch,
    headRepository: obj(run.head_repository)
  })
} as const;

const isPositiveInteger = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** The run's pull requests in this repository, as "#1, #2". GitHub lists none for a fork's run. */
function runPullRequests(run: Record<string, unknown>, repository: Record<string, unknown>): string {
  if (!isPositiveInteger(repository.id)) return '';
  const numbers = objs(run.pull_requests)
    .filter((pullRequest) => obj(obj(pullRequest.base).repo).id === repository.id)
    .map((pullRequest) => pullRequest.number)
    .filter(isPositiveInteger);
  return [...new Set(numbers)].slice(0, MAX_RUN_PULL_REQUESTS).map((number) => `#${number}`).join(', ');
}

/** The run's branch, with its repository unless that is this one: a fork's `main` is not ours. */
function runBranch(branch: unknown, headRepository: Record<string, unknown>, repository: Record<string, unknown>): string {
  const name = exact(branch);
  if (!name || (isPositiveInteger(repository.id) && headRepository.id === repository.id)) return name;
  const source = exact(headRepository.full_name);
  return source ? `${source}:${name}` : `${name} (may be in a fork)`;
}

/** A check or workflow run as a message, or null for any other event. A field GitHub left out has no line. */
function githubRunInbound(event: string, body: Record<string, unknown>): ServiceInbound | null {
  if (!Object.hasOwn(GITHUB_RUN_READERS, event)) return null;
  const run = obj(body[event]);
  const repository = obj(body.repository);
  const { label, names, branch, headRepository } = GITHUB_RUN_READERS[event as keyof typeof GITHUB_RUN_READERS](run, body);
  const name = names.map((candidate) => oneLine(candidate)).find(Boolean) ?? '';
  const action = oneLine(body.action);
  // A rerun request still carries the last run's conclusion.
  const outcome = (action === 'completed' && oneLine(run.conclusion)) || action;
  const repo = oneLine(repository.full_name);
  const sender = oneLine(obj(body.sender).login);
  const branchName = runBranch(branch, headRepository, repository);
  const commit = exact(run.head_sha);
  const pullRequests = runPullRequests(run, repository);
  const url = exact(run.html_url, RUN_URL) || exact(repository.html_url, RUN_URL);
  const subject = `GitHub ${event}${outcome ? ` (${outcome})` : ''}`;
  const where = repo ? ` on ${repo}` : '';
  return {
    title: `${subject}${name ? `: ${name}` : ''}${where}`.slice(0, 120),
    ...(sender ? { from: sender } : {}),
    message: [
      `${subject}${where}`,
      name && `${label}: ${name}`,
      pullRequests && `Related pull requests: ${pullRequests}`,
      branchName && `Branch: ${branchName}`,
      commit && `Commit: ${commit}`,
      sender && `By: ${sender}`,
      url && `Link: ${url}`
    ].filter(Boolean).join('\n')
  };
}

/** Whether a GitHub delivery is one this endpoint's person chose. No list is every delivery. */
export function githubEventWanted(events: readonly GithubWebhookEvent[] | undefined, headers: IncomingHttpHeaders, body: unknown): boolean {
  if (!events) return true;
  const event = header(headers, 'x-github-event');
  if (event === 'pull_request' || event === 'issues' || event === 'push') return events.includes(event);
  if (event === 'check_run' || event === 'workflow_run') {
    return events.includes('checks_failed') && obj(obj(body)[event]).conclusion === 'failure';
  }
  return false;
}

export function inboundFromService(source: ServiceSource, headers: IncomingHttpHeaders, body: unknown): ServiceInbound {
  const b = obj(body);
  if (source === 'telegram') {
    const m = obj(b.message ?? b.edited_message ?? b.channel_post);
    const text = cut(m.text ?? m.caption);
    if (!text) return { skip: true, reason: 'no text' };
    const from = obj(m.from);
    const chat = obj(m.chat);
    const who = (typeof from.username === 'string' && from.username) ? `@${from.username}` : cut(from.first_name, 80) || 'someone';
    const where = cut(chat.title, 80) || (chat.id !== undefined ? `chat ${String(chat.id)}` : '');
    return {
      title: text.length > 60 ? `${text.slice(0, 59)}…` : text,
      from: who,
      message: [`Telegram message from ${who}${where ? ` in ${where}` : ''}:`, text].join('\n')
    };
  }
  if (source === 'github') {
    const event = header(headers, 'x-github-event') ?? 'event';
    if (event === 'ping') return { skip: true, reason: 'ping' };
    const run = githubRunInbound(event, b);
    if (run) return run;
    const action = typeof b.action === 'string' ? b.action : '';
    const repo = cut(obj(b.repository).full_name, 120);
    const sender = cut(obj(b.sender).login, 80);
    const item = obj(b.pull_request ?? b.issue ?? b.release ?? b.discussion);
    const comment = obj(b.comment);
    const itemTitle = cut(item.title ?? item.name, 200);
    const url = cut(comment.html_url ?? item.html_url ?? obj(b.repository).html_url, 300);
    const text = cut(comment.body ?? item.body);
    const head = `GitHub ${event}${action ? ` (${action})` : ''}${repo ? ` on ${repo}` : ''}`;
    return {
      title: itemTitle ? `${head}: ${itemTitle}`.slice(0, 120) : head,
      ...(sender ? { from: sender } : {}),
      message: [head, itemTitle && `Title: ${itemTitle}`, sender && `By: ${sender}`, url && `Link: ${url}`, text && `\n${text}`].filter(Boolean).join('\n')
    };
  }
  // linear
  const type = typeof b.type === 'string' ? b.type : 'event';
  const action = typeof b.action === 'string' ? b.action : '';
  const data = obj(b.data);
  const ident = cut(data.identifier, 40);
  const itemTitle = cut(data.title ?? obj(data.issue).title, 200);
  const actor = cut(obj(b.actor).name, 80);
  const url = cut(b.url ?? data.url, 300);
  const text = cut(data.body ?? data.description);
  const head = `Linear ${type}${action ? ` (${action})` : ''}${ident ? ` ${ident}` : ''}`;
  return {
    title: itemTitle ? `${head}: ${itemTitle}`.slice(0, 120) : head,
    ...(actor ? { from: actor } : {}),
    message: [head, itemTitle && `Title: ${itemTitle}`, actor && `By: ${actor}`, url && `Link: ${url}`, text && `\n${text}`].filter(Boolean).join('\n')
  };
}
