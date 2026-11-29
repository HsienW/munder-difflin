/**
 * WHICH SUBMIT KEYS A CONSOLE HOST DELIVERS (#695).
 *
 * Windows runs agents in a pseudo console, and the inbox conhost of Windows 10 (builds 17763 to 19045) predates
 * microsoft/terminal#4856: its VT input parser drops a CSI sequence whose final byte it does not know, and Claude's
 * submit key `ESC[13u` ends in `u`. Build 20348 (Windows 11, Server 2022) passes it through. On #695's Windows 10 the
 * text reached the box and none of the four CSI u presses submitted it.
 *
 * Measured on Windows 11 26300 (inbox conhost, node-pty without useConptyDll, Claude Code 2.1.317):
 *  - the console keeps VT input on for the whole session, and no tool a session runs attaches to it (evidence-695 V11);
 *  - CSI u submits with the environment a Start menu launch gives, where Claude pushes no kitty mode (V3).
 * So Windows 11 needs nothing here. The Windows 10 row is inferred from #4856 and #695's log, and #695's
 * acceptance run confirms or corrects it (the `submit-key-policy` and `pty-submit` log lines).
 *
 * A host is described by what it does with input, never by its name: the rules are data, and a host no rule matches
 * delivers everything, which is how every host behaved before this file. Pure: what it reads (the platform,
 * os.release(), the env and config values) is handed in by main.
 */
import { CLAUDE_SUBMIT_KEY, PLAIN_RETURN_KEY, submitKeyName } from './providerAutomation';

export type ConsoleHostKind = 'inbox-conhost' | 'bundled-openconsole' | 'unix-pty';
export type KeyDelivery = 'delivered' | 'dropped' | 'unknown';

export type ConsoleProfileBasis =
  /** A row of the rules matched. */
  | 'rule'
  /** None matched: delivered, as always. */
  | 'no-rule'
  /** os.release() gave a string with no build in it: unknown, typed as always. */
  | 'build-unreadable'
  /** Reading os.release() threw: unknown, typed as always. */
  | 'detect-failed';

export interface ConsoleInputProfile {
  hostKind: ConsoleHostKind;
  /** The Windows build, or null off Windows or when it could not be read. */
  windowsBuild: number | null;
  /** What this host does with a CSI u key (`ESC[13u`). */
  csiUDelivery: KeyDelivery;
  /** Why the profile is what it is, for the log line (never the raw environment). */
  basis: ConsoleProfileBasis;
}

export interface ConsoleInputRule {
  hostKind: ConsoleHostKind;
  /** Matches builds below this one (exclusive). */
  belowWindowsBuild: number;
  csiUDelivery: KeyDelivery;
  /** Where the rule comes from, kept with it so it can be checked again. */
  reference: string;
}

/** The first Windows build whose inbox conhost passes unknown CSI input through. */
export const CSI_PASSTHROUGH_WINDOWS_BUILD = 20348;

export const CONSOLE_INPUT_RULES: readonly ConsoleInputRule[] = Object.freeze([
  { hostKind: 'inbox-conhost', belowWindowsBuild: CSI_PASSTHROUGH_WINDOWS_BUILD, csiUDelivery: 'dropped', reference: 'microsoft/terminal#4856' }
]);

export interface ConsoleHostFacts {
  /** process.platform. */
  platform: string;
  /** os.release(), or null when reading it threw. */
  osRelease: string | null;
  /** The pty spawns with node-pty's bundled conpty.dll and OpenConsole (pty.ts PTY_USE_CONPTY_DLL). */
  usesBundledConpty: boolean;
}

const WINDOWS_RELEASE = /^\d+\.\d+\.(\d+)/;

/** The Windows build in an os.release() string ('10.0.19045' is 19045), or null for anything else. Never throws. */
export function windowsBuildOf(osRelease: string | null | undefined): number | null {
  if (typeof osRelease !== 'string') return null;
  const buildMatch = WINDOWS_RELEASE.exec(osRelease.trim());
  if (!buildMatch) return null;
  const build = Number(buildMatch[1]);
  return Number.isSafeInteger(build) && build > 0 ? build : null;
}

function hostKindOf(facts: ConsoleHostFacts): ConsoleHostKind {
  if (facts.platform !== 'win32') return 'unix-pty';
  return facts.usesBundledConpty ? 'bundled-openconsole' : 'inbox-conhost';
}

/** What this host does with the submit keys, by the first rule that matches it. */
export function consoleInputProfileFor(facts: ConsoleHostFacts, rules: readonly ConsoleInputRule[] = CONSOLE_INPUT_RULES): ConsoleInputProfile {
  const hostKind = hostKindOf(facts);
  if (hostKind === 'unix-pty') return { hostKind, windowsBuild: null, csiUDelivery: 'delivered', basis: 'no-rule' };
  const windowsBuild = windowsBuildOf(facts.osRelease);
  const ruled = rules.some((rule) => rule.hostKind === hostKind);
  if (windowsBuild === null) {
    // A host no rule is about delivers everything, read or not; one a rule is about is unknown without its build.
    if (!ruled) return { hostKind, windowsBuild, csiUDelivery: 'delivered', basis: 'no-rule' };
    return { hostKind, windowsBuild, csiUDelivery: 'unknown', basis: facts.osRelease === null ? 'detect-failed' : 'build-unreadable' };
  }
  const matched = rules.find((rule) => rule.hostKind === hostKind && windowsBuild < rule.belowWindowsBuild);
  return matched
    ? { hostKind, windowsBuild, csiUDelivery: matched.csiUDelivery, basis: 'rule' }
    : { hostKind, windowsBuild, csiUDelivery: 'delivered', basis: 'no-rule' };
}

/**
 * The submit key fallback setting, as graphicsMode.ts reads its own:
 *  - 'auto' (the default): a key this host is known to drop is replaced; any other host types as always;
 *  - 'on': replaced on every host. To run the Windows 10 path on Windows 11, and a way out for a host 'auto' misreads;
 *  - 'off': never replaced.
 * The env var wins over config.json (no UI yet: read once at startup, a change applies on the next start).
 */
export type SubmitKeyFallbackMode = 'auto' | 'on' | 'off';
export const SUBMIT_KEY_FALLBACK_MODES: readonly SubmitKeyFallbackMode[] = ['auto', 'on', 'off'];
export const DEFAULT_SUBMIT_KEY_FALLBACK_MODE: SubmitKeyFallbackMode = 'auto';
export const SUBMIT_KEY_FALLBACK_ENV = 'MD_SUBMIT_KEY_FALLBACK';

/** The mode from a stored value, or null when it is not one. Exact, as parseGraphicsMode: no aliases. */
export function parseSubmitKeyFallbackMode(value: unknown): SubmitKeyFallbackMode | null {
  return typeof value === 'string' && (SUBMIT_KEY_FALLBACK_MODES as readonly string[]).includes(value) ? (value as SubmitKeyFallbackMode) : null;
}

/** The mode an env var asks for: trimmed and lower-cased, then exact. */
function parseSubmitKeyFallbackEnv(envValue: string): SubmitKeyFallbackMode | null {
  return parseSubmitKeyFallbackMode(envValue.trim().toLowerCase());
}

export type SubmitKeyFallbackSource = 'env' | 'config' | 'default';

export interface SubmitKeyPolicy {
  /** Keys this host drops, each with the key to press in its place. Empty: every key as always. */
  replaceDropped: ReadonlyMap<string, string>;
  mode: SubmitKeyFallbackMode;
  modeSource: SubmitKeyFallbackSource;
  /** An env or config value that was set and is not a mode: ignored, and said in the log by its type only. */
  invalidSetting?: { source: 'env' | 'config'; valueType: string };
  profile: ConsoleInputProfile;
}

/** No key is replaced: every host as before #695. */
export const NO_KEY_REPLACEMENTS: ReadonlyMap<string, string> = new Map<string, string>();

/** The keys each delivery replaces, and with what. */
const DROPPED_KEY_REPLACEMENTS: ReadonlyMap<string, string> = new Map([[CLAUDE_SUBMIT_KEY, PLAIN_RETURN_KEY]]);

function valueTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/** Which keys to replace on this host, and why, from its profile and the setting. Never throws. */
export function submitKeyPolicyFor(profile: ConsoleInputProfile, envValue: string | undefined, configValue: unknown): SubmitKeyPolicy {
  let invalidSetting: SubmitKeyPolicy['invalidSetting'];
  let mode: SubmitKeyFallbackMode = DEFAULT_SUBMIT_KEY_FALLBACK_MODE;
  let modeSource: SubmitKeyFallbackSource = 'default';
  const fromEnv = typeof envValue === 'string' && envValue.trim() !== '' ? parseSubmitKeyFallbackEnv(envValue) : null;
  const fromConfig = parseSubmitKeyFallbackMode(configValue);
  if (fromEnv) { mode = fromEnv; modeSource = 'env'; }
  else if (fromConfig) { mode = fromConfig; modeSource = 'config'; }
  // The first value set and unusable is said, never its text.
  if (typeof envValue === 'string' && envValue.trim() !== '' && !fromEnv) invalidSetting = { source: 'env', valueType: valueTypeOf(envValue) };
  else if (configValue !== undefined && !fromConfig) invalidSetting = { source: 'config', valueType: valueTypeOf(configValue) };
  const replace = mode === 'on' || (mode === 'auto' && profile.csiUDelivery === 'dropped');
  return { replaceDropped: replace ? DROPPED_KEY_REPLACEMENTS : NO_KEY_REPLACEMENTS, mode, modeSource, ...(invalidSetting ? { invalidSetting } : {}), profile };
}

/** The policy as one log line: key names only (never raw bytes, so the JSONL holds no ESC), never a setting's text. */
export function submitKeyPolicyLogEntry(policy: SubmitKeyPolicy): Record<string, unknown> {
  return {
    kind: 'submit-key-policy',
    mode: policy.mode,
    modeSource: policy.modeSource,
    hostKind: policy.profile.hostKind,
    windowsBuild: policy.profile.windowsBuild,
    csiUDelivery: policy.profile.csiUDelivery,
    basis: policy.profile.basis,
    replaces: [...policy.replaceDropped].map(([dropped, pressed]) => `${submitKeyName(dropped)}→${submitKeyName(pressed)}`),
    ...(policy.invalidSetting ? { invalidSetting: policy.invalidSetting } : {})
  };
}
