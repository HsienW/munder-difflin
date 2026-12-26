/**
 * Full-text search for the memory tab's TEXT SEARCH box and the voice
 * get_memory fallback (`hive:textSearch`). Reads board.md, tasks.json and
 * every agent's memory.md (archived agents included) line by line, and keeps
 * the first 3 lines of each file that hold the query as plain text, case
 * ignored, with about 40 characters each side.
 *
 * A file that cannot be read is reported only when no other file matched, so
 * a failure never reads as "nothing matched".
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface HiveTextHit { source: string; excerpt: string }
export interface HiveTextSearchResult { ok: boolean; results: HiveTextHit[]; error?: string }

export interface HiveTextSource {
  root(): string | null;
}

export const TEXT_SEARCH_MAX_QUERY = 500;
/** Hits kept per file. */
export const TEXT_SEARCH_PER_FILE = 3;
/** Characters kept on each side of a match. */
const CONTEXT = 40;

/** A path that is not there. ENOTDIR is what macOS and Linux answer when a
 *  part of the path is a file (`agents/.DS_Store/memory.md`); Windows answers
 *  ENOENT for the same path. */
export function isMissingFileError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function searchHiveText(hive: HiveTextSource, query: unknown): Promise<HiveTextSearchResult> {
  if (typeof query !== 'string' || !query.trim()) return { ok: false, results: [], error: 'empty query' };
  const q = query.trim();
  if (q.length > TEXT_SEARCH_MAX_QUERY) return { ok: false, results: [], error: 'query too long' };

  const needle = q.toLowerCase();
  const results: HiveTextHit[] = [];
  const unreadable: string[] = [];

  try {
    const root = hive.root();
    if (!root) return { ok: false, results: [], error: 'no hive' };
    const targets = [
      { path: join(root, 'board.md'), source: 'board.md' },
      { path: join(root, 'tasks.json'), source: 'tasks.json' }
    ];
    try {
      for (const id of await readdir(join(root, 'agents'))) {
        targets.push({ path: join(root, 'agents', id, 'memory.md'), source: `${id}/memory.md` });
      }
    } catch (error) {
      if (!isMissingFileError(error)) unreadable.push('agents');
    }

    for (const { path, source } of targets) {
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch (error) {
        if (!isMissingFileError(error)) unreadable.push(source);
        continue;
      }
      let hits = 0;
      for (const line of text.split('\n')) {
        if (hits >= TEXT_SEARCH_PER_FILE) break;
        const idx = line.toLowerCase().indexOf(needle);
        if (idx === -1) continue;
        results.push({ source, excerpt: line.slice(Math.max(0, idx - CONTEXT), idx + needle.length + CONTEXT).trim() });
        hits++;
      }
    }
  } catch (error) {
    // Not a file read: those are caught above. The search stopped part way.
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, results: [], error: message || 'search failed' };
  }

  if (results.length === 0 && unreadable.length) {
    return { ok: false, results: [], error: `could not read ${unreadable.join(', ')}` };
  }
  return { ok: true, results };
}
