/** A word of a command line, where it sits, and whether it was fully quoted. */
export interface Word { value: string; start: number; end: number; quoted: boolean }

/** Quotes count around a whole word, or around the whole value of `--flag="a b"`. */
export function wordsOf(line: string): Word[] {
  const out: Word[] = [];
  const re = /"([^"]*)"|'([^']*)'|(-[^\s"'=]*=)(?:"([^"]*)"|'([^']*)')(?!\S)|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const full = m[1] ?? m[2];
    const value = full ?? (m[3] === undefined ? m[6] : m[3] + (m[4] ?? m[5]));
    out.push({ value, start: m.index, end: m.index + m[0].length, quoted: full !== undefined });
  }
  return out;
}

/** Split a command string into argv, respecting double/single quotes so a model
 *  value with spaces (agy's `--model "Gemini 3.1 Pro (High)"`) stays one token.
 *  Quotes are stripped from the result.
 *
 *  Shared because BOTH sides split command lines: the renderer's spawn flows
 *  (AddAgentModal, restore, command center) and main's god-hired-worker path
 *  (processSpawnRequest). They used to carry byte-identical copies, which is an
 *  invitation for the two to drift — and a worker whose command line splits
 *  differently from the renderer's is exactly the class of silent breakage the
 *  spawn-request fix exists to prevent. */
export function tokenizeCommand(command: string): string[] {
  return wordsOf(command).map((w) => w.value);
}

/** Join a launcher and its arguments into ONE command-line string for a hook
 *  config, quoting only the parts that actually need it.
 *
 *  Hook configs take a command as a single string, so every part that contains
 *  a space has to survive whatever shell the agent CLI hands it to. Quoting
 *  parts that need nothing is not harmless on Windows — that is what the
 *  unquoted Codex/agy/grok variant exists to avoid — so this quotes per part
 *  rather than wholesale. A flag's value is quoted after the `=`, so the
 *  flag still reads as one. */
export function joinCommandLine(parts: string[]): string {
  return parts.map((part) => (/\s/.test(part) ? part.replace(/^(-[^\s"'=]*=)?([^]*)$/, '$1"$2"') : part)).join(' ');
}
