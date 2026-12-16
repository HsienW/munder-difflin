/**
 * SLACK WEB API, ONE EXCHANGE. Every call to https://slack.com/api/<method>
 * (posting a reply or a DM, the poller's reads, the token checks) goes through
 * requestSlackWebApi: one request, and exactly one answer, whatever order
 * node's events arrive in. No electron here, so the tests load it as is.
 *
 * Why one place: once a response has started, node stops reporting errors on
 * the request, and a socket that is already closed never times out. A reply
 * that Slack (or a proxy in the way) cut off mid body therefore reached no
 * handler at all, and the promise stayed pending for good: the done summary
 * poller kept its in-flight flag set and never ran again, the loopback /reply
 * call hung, and a poller sweep never re-armed its timer. fetchText.ts found
 * and fixed the same trap for downloads; this is that fix for the Web API.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';

/** Socket inactivity timeout for Slack Web API calls (matches fetchText.ts's 12s). */
export const SLACK_API_TIMEOUT_MS = 12_000;
/** Why a reply that started but never finished is refused. */
export const SLACK_REPLY_CUT_OFF = 'the connection closed before Slack finished its reply';
/** Why a request that went quiet is refused. */
export const SLACK_REPLY_TIMED_OUT = 'timed out';

/** A Web API reply as it arrived: only ever a complete one. */
export interface SlackWebApiReply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface SlackWebApiRequest {
  /** The Web API method, e.g. `chat.postMessage`. */
  apiMethod: string;
  /** Bearer token. Sent only in the Authorization header, never logged. */
  token: string;
  contentType: string;
  payload: string;
  /** Socket inactivity timeout; anything not a positive finite number means the default. */
  timeoutMs?: number;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function usableTimeoutMs(timeoutMs: number | undefined): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : SLACK_API_TIMEOUT_MS;
}

/**
 * POST one Web API call and resolve the complete reply, or reject with why it
 * did not arrive: the request failed, it went quiet past the timeout, or the
 * connection closed before the reply was whole. A short body is never handed
 * back as if it were the reply: `end` is the only success.
 */
export function requestSlackWebApi(request: SlackWebApiRequest): Promise<SlackWebApiReply> {
  return new Promise<SlackWebApiReply>((resolve, reject) => {
    // Settle ONCE, whatever order the events come in.
    let settled = false;
    const settle = (error: Error | null, reply?: SlackWebApiReply): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error); else resolve(reply as SlackWebApiReply);
    };
    const timeoutMs = usableTimeoutMs(request.timeoutMs);
    try {
      const req = httpsRequest({
        method: 'POST',
        hostname: 'slack.com',
        path: `/api/${request.apiMethod}`,
        headers: {
          'content-type': request.contentType,
          'content-length': Buffer.byteLength(request.payload),
          authorization: `Bearer ${request.token}`
        }
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => settle(null, { status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        // Once a response exists these are the only events that report a
        // failure; `end` has already settled a reply that arrived whole.
        res.on('error', (error) => settle(asError(error)));
        res.on('aborted', () => settle(new Error(SLACK_REPLY_CUT_OFF)));
        res.on('close', () => settle(new Error(SLACK_REPLY_CUT_OFF)));
      });
      req.on('error', (error) => settle(asError(error)));
      // Node has no default socket timeout: a peer that accepts the connection
      // but never answers would otherwise leave this pending for good.
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(SLACK_REPLY_TIMED_OUT));
        settle(new Error(SLACK_REPLY_TIMED_OUT));
      });
      req.end(request.payload);
    } catch (error) {
      // httpsRequest throws synchronously on a header it cannot send (a token
      // holding a line break, for one). That is a failed call, not a crash.
      settle(asError(error));
    }
  });
}

/** The reply body as a JSON object, or null when it is not one (unclosed,
 *  empty, `null`, an array, a bare value). */
export function parseSlackReply(body: Buffer): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/** A field of a parsed reply when it is a string, else undefined. */
export function replyString(reply: Record<string, unknown>, field: string): string | undefined {
  const value = reply[field];
  return typeof value === 'string' ? value : undefined;
}
