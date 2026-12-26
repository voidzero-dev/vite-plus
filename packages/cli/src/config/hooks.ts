import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

import { readJsonFile } from '../utils/json.ts';

export const SUPPORTED_GIT_HOOK_NAMES = [
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-rebase',
  'post-rewrite',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-auto-gc',
];

export const DEFAULT_HOOKS_DIR = '.vite-hooks';

/** Local git config: user chose `vp hooks disable` (survives prepare / vp config). */
const PREFERENCE_DISABLED_KEY = 'vp.hooks.disabled';
/** Local git config: last hooks directory used by enable (relative to setup cwd). */
const PREFERENCE_DIR_KEY = 'vp.hooks.dir';
/** Local git config: `git rev-parse --show-prefix` when the dir was stored. `.` = worktree root. */
const PREFERENCE_PREFIX_KEY = 'vp.hooks.prefix';
const ROOT_PREFIX_TOKEN = '.';

// Build nested dirname expression: depth 3 → dirname "$(dirname "$(dirname "$0"))"
function nestedDirname(depth: number): string {
  let expr = '"$0"';
  for (let i = 0; i < depth; i++) {
    expr = `"$(dirname ${expr})"`;
  }
  return expr;
}

// The shell script that dispatches to user-defined hooks in <dir>/
// `depth` = number of path segments in `dir` + 2 (for `_` subdir + hook filename)
//
// A hook can run `vp config` (for example `pnpm install` with `prepare: vp config`
// in post-checkout), and vite-plus 1.8.0 and earlier rewrite this file in place.
// dash and BusyBox ash read a sourced file in blocks of 1–8 KiB and read the next
// block only when they need it, so they can parse bytes of the new file after the
// hook (#3567). The brace group makes the shell parse the whole script before the
// hook runs.
export function hookScript(dir: string): string {
  // Count segments: ".vite-hooks" → 1, ".config/husky" → 2
  // Git accepts forward slashes on every platform; Windows also accepts its
  // native backslash. On POSIX, a backslash is a literal filename character.
  const separators = process.platform === 'win32' ? /[\\/]/ : /\//;
  const segments = dir.split(separators).filter((s) => s !== '' && s !== '.').length;
  const depth = segments + 2; // +2 for _ subdir and hook filename
  const rootExpr = nestedDirname(depth);
  return `#!/usr/bin/env sh
# Read the whole file before the hook runs. A hook that runs vp config can rewrite it.
{
{ [ "$HUSKY" = "2" ] || [ "$VP_GIT_HOOKS" = "2" ] || [ "$VITE_GIT_HOOKS" = "2" ]; } && set -x
n=$(basename "$0")
s=$(dirname "$(dirname "$0")")/$n

[ ! -f "$s" ] && exit 0

# A checkout path containing ':' cannot be part of a PATH entry.
case "$PWD" in
  *:*) __vp_hook_prefix= ;;
  *) __vp_hook_prefix="$PWD/" ;;
esac
i="\${XDG_CONFIG_HOME:-$HOME/.config}/vite-plus/hooks-init.sh"
[ ! -f "$i" ] && i="\${XDG_CONFIG_HOME:-$HOME/.config}/husky/init.sh"
[ -f "$i" ] && . "$i"

{ [ "\${HUSKY-}" = "0" ] || [ "\${VP_GIT_HOOKS-}" = "0" ] || [ "\${VITE_GIT_HOOKS-}" = "0" ]; } && exit 0

d=${rootExpr}
# Root hooks follow cd. Only prefix relative subdirectories that fit in PATH.
case "$d" in
  [A-Za-z]:*)
    # Git for Windows can pass a drive-letter hook path. Its colon would split PATH.
    d=$(CDPATH= cd "$d" && pwd -P) || exit 1
    ;;
  .|/*|*:*) ;;
  *) d="$__vp_hook_prefix$d" ;;
esac
__vp_shell=/bin/sh
[ -x "$__vp_shell" ] || __vp_shell=$(command -v sh)

export PATH="$d/node_modules/.bin:$PATH"
"$__vp_shell" -e "$s" "$@"
c=$?

[ $c != 0 ] && echo "VITE+ - $n script failed (code $c)"
[ $c = 127 ] && echo "VITE+ - command not found in PATH=$PATH"
exit $c
}
`;
}

/** The per-hook stub written to `<dir>/_/<hook>`; it sources the `h` dispatcher. */
export const HOOK_STUB_SCRIPT = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n';

export interface InstallResult {
  message: string;
  isError: boolean;
  /** `git-not-found`: the `git` binary is not installed. `vp config` skips the hooks step for it. */
  reason?: 'git-not-found';
}

export interface UnsafeHookInstallPath {
  kind: 'symbolic' | 'linked' | 'not-directory' | 'not-file';
  relativePath: string;
}

export interface HooksStatus {
  hooksDir: string;
  userDisabled: boolean;
  hooksPath: string | null;
  ownsHooksPath: boolean;
  dispatcherInstalled: boolean;
  projectHooks: Array<string>;
  lines: Array<string>;
}

export function normalizeHooksPath(hooksPath: string): string {
  let normalized = normalize(hooksPath);
  while (normalized.endsWith(sep)) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function gitRevParse(...flags: Array<string>): string | InstallResult {
  const result = spawnSync('git', ['rev-parse', ...flags]);
  const spawnError: NodeJS.ErrnoException | undefined = result.error;
  if (spawnError?.code === 'ENOENT') {
    return { message: 'git command not found', isError: true, reason: 'git-not-found' };
  }
  if (result.status === null || result.status === undefined) {
    // git is installed, but a signal stopped it or the OS refused to start it.
    const cause = spawnError?.message ?? result.signal ?? 'no exit status';
    return { message: `failed to run git rev-parse (${cause})`, isError: true };
  }
  if (result.status !== 0) {
    return { message: ".git can't be found", isError: false };
  }
  return result.stdout.toString();
}

function getGitToplevel(): string | InstallResult {
  const output = gitRevParse('--show-toplevel');
  return typeof output === 'string' ? realpathOrSelf(output.trim()) : output;
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Resolve a core.hooksPath value against the worktree root for ownership checks. */
function resolveHooksPath(hooksPath: string, gitRoot: string): string {
  const resolved = isAbsolute(hooksPath) ? hooksPath : resolve(gitRoot, hooksPath);
  return normalizeHooksPath(realpathOrSelf(resolved));
}

function hooksPathsEqual(a: string, b: string, gitRoot: string): boolean {
  return resolveHooksPath(a, gitRoot) === resolveHooksPath(b, gitRoot);
}

export function findUnsafeHookInstallPath(root: string, dir: string): UnsafeHookInstallPath | null {
  const projectRoot = resolve(root);
  const internalPath = resolve(projectRoot, dir, '_');
  const relativeInternalPath = relative(projectRoot, internalPath);
  let currentPath = projectRoot;

  for (const component of relativeInternalPath.split(sep).filter(Boolean)) {
    currentPath = join(currentPath, component);
    const stats = lstatSync(currentPath, { throwIfNoEntry: false });
    if (!stats) {
      return null;
    }
    if (stats.isSymbolicLink()) {
      return { kind: 'symbolic', relativePath: relative(projectRoot, currentPath) };
    }
    if (!stats.isDirectory()) {
      return { kind: 'not-directory', relativePath: relative(projectRoot, currentPath) };
    }
  }

  for (const filename of ['husky.sh', '.gitignore', 'h', ...SUPPORTED_GIT_HOOK_NAMES]) {
    const filePath = join(internalPath, filename);
    const stats = lstatSync(filePath, { throwIfNoEntry: false });
    if (!stats) {
      continue;
    }
    if (stats.isSymbolicLink()) {
      return { kind: 'symbolic', relativePath: relative(projectRoot, filePath) };
    }
    if (!stats.isFile()) {
      return { kind: 'not-file', relativePath: relative(projectRoot, filePath) };
    }
    if (stats.nlink > 1) {
      return { kind: 'linked', relativePath: relative(projectRoot, filePath) };
    }
  }
  return null;
}

function describeUnsafeHookInstallPath(unsafePath: UnsafeHookInstallPath): string {
  if (unsafePath.kind === 'symbolic') {
    return `symbolic hook path "${unsafePath.relativePath}" not allowed`;
  }
  if (unsafePath.kind === 'linked') {
    return `multiply linked hook path "${unsafePath.relativePath}" not allowed`;
  }
  if (unsafePath.kind === 'not-directory') {
    return `hook path "${unsafePath.relativePath}" is not a directory`;
  }
  return `hook path "${unsafePath.relativePath}" is not a file`;
}

const GENERATED_HOOK_MODE = 0o755;

/**
 * Replace a stale generated hook file with a new file. A hook shell that sourced an
 * older dispatcher keeps that file open and can read more of it after the hook
 * runs `vp config` (#3567). An in-place write would give that shell bytes of the
 * new file. A rename leaves the shell on the old file. Fall back to an in-place
 * write when the temp file or the rename fails, for example when Windows locks
 * the target.
 */
function writeGeneratedHookFile(filePath: string, content: string): void {
  try {
    const stats = lstatSync(filePath, { throwIfNoEntry: false });
    if (
      stats?.isFile() &&
      stats.size === Buffer.byteLength(content) &&
      (process.platform === 'win32'
        ? (stats.mode & 0o200) !== 0
        : (stats.mode & 0o7777) === GENERATED_HOOK_MODE) &&
      readFileSync(filePath, 'utf8') === content
    ) {
      return;
    }
  } catch {
    // An unreadable file may still be replaceable.
  }

  // A random name cannot match a temp file from a crashed run, or from a run in
  // another container that has the same pid.
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    // `wx` refuses an existing path, so the write never follows a link at the
    // temp path. `findUnsafeHookInstallPath` checks only the final names.
    writeFileSync(tempPath, content, { flag: 'wx', mode: GENERATED_HOOK_MODE });
    chmodSync(tempPath, GENERATED_HOOK_MODE);
    renameSync(tempPath, filePath);
    return;
  } catch {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // A temp file that Windows still locks stays behind. The fallback still runs.
    }
  }
  writeFileSync(filePath, content, { mode: GENERATED_HOOK_MODE });
  chmodSync(filePath, GENERATED_HOOK_MODE);
}

function gitConfigGet(key: string, options?: { local?: boolean; bool?: boolean }): string | null {
  const args = ['config'];
  if (options?.local) {
    args.push('--local');
  }
  if (options?.bool) {
    args.push('--bool');
  }
  args.push('--get', key);
  const result = spawnSync('git', args);
  if (result.status !== 0) {
    return null;
  }
  return result.stdout?.toString().trim() || null;
}

// Every git config write takes `config.lock`, which linked worktrees share.
// Concurrent `vp config` runs fail on that lock, so skip writes that change nothing.
function gitConfigLocalHas(key: string, value: string): boolean {
  const result = spawnSync('git', ['config', '--local', '--get-all', key]);
  return result.status === 0 && result.stdout?.toString() === `${value}\n`;
}

function gitConfigLocalMissing(key: string): boolean {
  // status 1 = key not found
  return spawnSync('git', ['config', '--local', '--get-all', key]).status === 1;
}

// `git config` exits with CONFIG_NO_LOCK (-1) when it cannot take `config.lock`.
// https://github.com/git/git/blob/47fdf2208c5b94c8cc01c106b8f7c85efb91c926/config.h#L30-L31
// Git 2.37+ keeps the low 8 bits on every platform, so -1 becomes 255. Older Git for
// Windows can keep the full 32-bit value.
// https://github.com/git/git/blob/47fdf2208c5b94c8cc01c106b8f7c85efb91c926/common-exit.c#L14-L20
const GIT_CONFIG_LOCK_STATUSES: ReadonlySet<number | null> = new Set([255, 0xff_ff_ff_ff]);

// Git 2.56+ retries the lock for `core.configLockTimeout` (1s by default) and older Git
// does not retry. Turn off the Git retry so the wait below is the same on every version.
// https://git-scm.com/docs/git-config#Documentation/git-config.txt-coreconfigLockTimeout
const GIT_CONFIG_NO_LOCK_RETRY = ['-c', 'core.configLockTimeout=0'];

// Doubling delays: a writer holds the lock for a few ms, so most runs finish after
// the first wait. The total (1.55s) is close to Git's own 1s default.
const GIT_CONFIG_LOCK_RETRY_DELAYS_MS = [50, 100, 200, 400, 800];

// https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Atomics/wait
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// First runs in linked worktrees race for the shared lock. Every worktree writes
// the same values, so wait and stop as soon as another run has applied ours.
function writeGitConfig(args: Array<string>, isApplied: () => boolean) {
  const gitArgs = [...GIT_CONFIG_NO_LOCK_RETRY, ...args];
  let result = spawnSync('git', gitArgs);
  for (const delay of GIT_CONFIG_LOCK_RETRY_DELAYS_MS) {
    if (!GIT_CONFIG_LOCK_STATUSES.has(result.status)) {
      break;
    }
    sleepSync(delay);
    if (isApplied()) {
      return { status: 0, stderr: '' };
    }
    result = spawnSync('git', gitArgs);
  }
  return { status: result.status, stderr: result.stderr?.toString().trim() ?? '' };
}

function gitConfigSet(key: string, value: string) {
  if (gitConfigLocalHas(key, value)) {
    return { ok: true };
  }
  const result = writeGitConfig(['config', '--local', key, value], () =>
    gitConfigLocalHas(key, value),
  );
  if (result.status === null || result.status === undefined) {
    return { ok: false, error: 'git command not found' };
  }
  if (result.status !== 0) {
    return { ok: false, error: result.stderr || `failed to set ${key}` };
  }
  return { ok: true };
}

function gitConfigUnset(key: string) {
  if (gitConfigLocalMissing(key)) {
    return { ok: true };
  }
  const result = writeGitConfig(['config', '--local', '--unset-all', key], () =>
    gitConfigLocalMissing(key),
  );
  if (result.status === null || result.status === undefined) {
    return { ok: false, error: 'git command not found' };
  }
  // status 5 = key not found
  if (result.status !== 0 && result.status !== 5) {
    return { ok: false, error: result.stderr || `failed to unset ${key}` };
  }
  return { ok: true };
}

/** Whether the user ran `vp hooks disable` in this repo (local git config). */
export function isHooksUserDisabled(): boolean {
  return gitConfigGet(PREFERENCE_DISABLED_KEY, { local: true, bool: true }) === 'true';
}

export function setHooksUserDisabled(disabled: boolean): { ok: boolean; error?: string } {
  if (disabled) {
    return gitConfigSet(PREFERENCE_DISABLED_KEY, 'true');
  }
  return gitConfigUnset(PREFERENCE_DISABLED_KEY);
}

export function getStoredHooksDir(): string | null {
  return gitConfigGet(PREFERENCE_DIR_KEY, { local: true });
}

function getStoredHooksPrefix(): string | null {
  const value = gitConfigGet(PREFERENCE_PREFIX_KEY, { local: true });
  if (value === null || value === undefined) {
    return null;
  }
  if (value === ROOT_PREFIX_TOKEN) {
    return '';
  }
  return value.replace(/\/$/, '');
}

function setStoredHooksLocation(dir: string, prefix: string): { ok: boolean; error?: string } {
  const storedDir = gitConfigSet(PREFERENCE_DIR_KEY, dir);
  if (!storedDir.ok) {
    return storedDir;
  }
  return gitConfigSet(PREFERENCE_PREFIX_KEY, prefix || ROOT_PREFIX_TOKEN);
}

/**
 * Resolve the hooks directory: CLI flag > stored preference > default.
 */
export function resolveHooksDir(dir?: string): string {
  if (dir) {
    return dir;
  }
  return getStoredHooksDir() ?? DEFAULT_HOOKS_DIR;
}

export type HooksLocation = {
  toplevel: string;
  /** Absolute directory that was cwd when the hooks dir was chosen. */
  baseDir: string;
  /** Hooks directory relative to `baseDir`. */
  dir: string;
  /** `git rev-parse --show-prefix` of `baseDir` (empty at worktree root). */
  prefix: string;
  /** `core.hooksPath` value (git-root relative). */
  target: string;
};

function displayHooksDir(location: HooksLocation): string {
  return location.prefix ? `${location.prefix}/${location.dir}` : location.dir;
}

function getGitWorktree(): { toplevel: string; prefix: string } | InstallResult {
  // One git process prints both lines; the prefix line is empty at the worktree root.
  const output = gitRevParse('--show-toplevel', '--show-prefix');
  if (typeof output !== 'string') {
    return output;
  }
  const [toplevel = '', prefix = ''] = output.split('\n');
  return {
    toplevel: realpathOrSelf(toplevel.trim()),
    prefix: prefix.trim().replace(/\/$/, ''),
  };
}

export type ResolveHooksLocationOptions = {
  /**
   * When nothing is stored, bind the default dir to the worktree root (`root`)
   * or to the current git prefix (`cwd`). `enable` / `install` use `cwd` so a
   * subdirectory install still works; `status` / `disable` use `root` so a
   * nested cwd still finds the usual root dispatcher.
   */
  unstoredPrefix?: 'cwd' | 'root';
  /**
   * When nothing is stored, adopt `core.hooksPath` if it already points at a
   * Vite+ dispatcher (`_/h`). Covers custom dirs and pre-`vp hooks` clones.
   */
  adoptEffectiveDispatcher?: boolean;
};

function buildHooksLocation(
  git: { toplevel: string; prefix: string },
  hooksDir: string,
  prefix: string,
): HooksLocation | InstallResult {
  const dirError = validateHooksDir(hooksDir);
  if (dirError) {
    return dirError;
  }
  const baseDir = prefix ? resolve(git.toplevel, prefix) : git.toplevel;
  const target = prefix ? `${prefix}/${hooksDir}/_` : `${hooksDir}/_`;
  return { toplevel: git.toplevel, baseDir, dir: hooksDir, prefix, target };
}

function isVitePlusDispatcherScript(dispatcherDir: string): boolean {
  const dispatcherPath = join(dispatcherDir, 'h');
  try {
    const stats = lstatSync(dispatcherPath, { throwIfNoEntry: false });
    if (!stats || !stats.isFile()) {
      return false;
    }
    const content = readFileSync(dispatcherPath, 'utf8');
    return (
      content.includes('VP_GIT_HOOKS') ||
      content.includes('VITE_GIT_HOOKS') ||
      content.includes('VITE+ -')
    );
  } catch {
    return false;
  }
}

function tryAdoptEffectiveDispatcher(
  git: { toplevel: string; prefix: string },
  existing: string,
): HooksLocation | null {
  const abs = isAbsolute(existing) ? existing : resolve(git.toplevel, existing);
  let dispatcherDir: string;
  try {
    dispatcherDir = realpathSync(abs);
  } catch {
    return null;
  }
  if (!isVitePlusDispatcherScript(dispatcherDir)) {
    return null;
  }
  const hooksAbs = resolve(dispatcherDir, '..');
  const relHooks = relative(git.toplevel, hooksAbs);
  if (!relHooks || relHooks === '.' || relHooks.startsWith('..')) {
    return null;
  }
  const posixRel = relHooks.split(sep).join('/');
  let prefix = '';
  let dir = posixRel;
  if (posixRel === DEFAULT_HOOKS_DIR) {
    prefix = '';
    dir = DEFAULT_HOOKS_DIR;
  } else if (posixRel.endsWith(`/${DEFAULT_HOOKS_DIR}`)) {
    prefix = posixRel.slice(0, -(DEFAULT_HOOKS_DIR.length + 1));
    dir = DEFAULT_HOOKS_DIR;
  }
  const location = buildHooksLocation(git, dir, prefix);
  return 'isError' in location ? null : location;
}

/**
 * Resolve where hook files live.
 *
 * An explicit `dir` is relative to the current working directory (current
 * git prefix). Omitting it uses the stored dir + the prefix recorded at
 * enable/disable time, so later commands find the same tree from any cwd.
 */
export function resolveHooksLocation(
  dir?: string,
  options: ResolveHooksLocationOptions = {},
): HooksLocation | InstallResult {
  return resolveHooksLocationWithConfig(dir, options).location;
}

function resolveHooksLocationWithConfig(
  dir: string | undefined,
  options: ResolveHooksLocationOptions,
) {
  const git = getGitWorktree();
  if ('isError' in git) {
    return { location: git };
  }
  if (dir !== undefined) {
    return { location: buildHooksLocation(git, dir, git.prefix) };
  }

  const storedDir = getStoredHooksDir();
  if (storedDir) {
    const prefix = getStoredHooksPrefix() ?? git.prefix;
    return { location: buildHooksLocation(git, storedDir, prefix), storedDir };
  }

  const effectiveHooksPath = options.adoptEffectiveDispatcher ? getEffectiveHooksPath() : undefined;
  const adopted = effectiveHooksPath ? tryAdoptEffectiveDispatcher(git, effectiveHooksPath) : null;
  const prefix = options.unstoredPrefix === 'root' ? '' : git.prefix;
  return {
    location: adopted ?? buildHooksLocation(git, DEFAULT_HOOKS_DIR, prefix),
    storedDir,
    effectiveHooksPath,
  };
}

function validateHooksDir(dir: string): InstallResult | null {
  if (dir.includes('..')) {
    return { message: '.. not allowed', isError: true };
  }
  if (isAbsolute(dir)) {
    return { message: 'absolute hooks directory not allowed', isError: true };
  }
  if (relative(process.cwd(), resolve(process.cwd(), dir)) === '') {
    return { message: 'hooks directory must be a project subdirectory', isError: true };
  }
  return null;
}

function getEffectiveHooksPath(): string {
  const checkResult = spawnSync('git', ['config', '--get', 'core.hooksPath']);
  return checkResult.status === 0 ? checkResult.stdout?.toString().trim() : '';
}

function getScopedHooksPath(scope: 'local' | 'worktree'): string {
  const result = spawnSync('git', ['config', `--${scope}`, '--get', 'core.hooksPath']);
  return result.status === 0 ? result.stdout?.toString().trim() : '';
}

/**
 * SHA-256 of each file that a Husky 9 release writes to `.husky/_`. These files
 * only call the hooks in `.husky/`, so they hold no checks of the project.
 */
const GENERATED_HUSKY_FILE_HASHES = new Set([
  // .gitignore
  '684888c0ebb17f374298b65ee2807526c066094c701bcc7ebbe1c1095f494fc1',
  // Hook stubs: 9.0.1 to 9.1.0, 9.1.1 to 9.1.7
  'ac0574d1de5337c5d034f8ea867d42b2e5c41faa68a9ee663a49f1c448c91072',
  '34fe496008be71d8fdd446b2cce81e4bb0406109c130eafc583fbd9fe33244e2',
  // h: 9.0.1, 9.0.2 to 9.0.5, 9.0.6, 9.0.7 to 9.0.10, 9.0.11, 9.1.0 to 9.1.1, 9.1.2, 9.1.3 to 9.1.7
  'd6aaa6f3f7c11008c525e649161df4a93152f1e55d0887fa1d7b8d622735d380',
  'b02cb91cab7125a9e906be723a1b85297fc435a8307d429ae845546b4ee0ecde',
  '9db5d129c4eb822a773157d98cd8fb8f1b156b85e3193117fefe527ca6d45e91',
  '3b2cb21335e544b4ebce658ca47af4a69d2c77026cc4d3f8b2227c34d062b207',
  '548990e1c11285694096184993d907b258d41235461a7ca2551e3b53ff9d3a38',
  'c029a943acea5d6e2ddbaa271a1fb22c2da55d56b5c6fb59ca804ac9a4018708',
  'ae3413a8fe2b39372de48bdc9691f42055f089c0c7529834b2fb07a131585b6a',
  '70200b200ca709b0622784f93839a5b2872333a917a09afddefd7dc2d8cdc680',
  // husky.sh: 9.0.1 to 9.0.11 (empty), 9.1.0, 9.1.2 to 9.1.3, 9.1.4 to 9.1.7
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  '06066ea99512f392fa7cb8fd21eb0ed18e5f110ef017ddf322eeb732649c2f83',
  'ce73c58739f81ba56686a0be0d956abcfde81f63662ee5769581a82d6b9bee91',
  '21122903fca7209a13c991e5be68780636e28f1b8f0ae7ea07ed0065dfe37268',
]);

function isGeneratedHuskyFile(path: string): boolean {
  try {
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
    return GENERATED_HUSKY_FILE_HASHES.has(hash);
  } catch {
    // A file that cannot be read is not known to be unchanged.
    return false;
  }
}

type HuskyReplacement =
  | { kind: 'automatic' }
  | { kind: 'explicit' }
  | { kind: 'non-empty' }
  | { kind: 'blocked'; reason: string }
  | null;

/** Only reclaim a repository-local Husky setup after hooks were moved. */
function getHuskyReplacement(
  hooksPath: string,
  location: HooksLocation,
  replaceHusky: boolean,
): HuskyReplacement {
  const blocked = (reason: string): HuskyReplacement =>
    replaceHusky ? { kind: 'blocked', reason } : null;
  const normalized = normalizeHooksPath(hooksPath);
  if (normalized !== '.husky' && normalized !== join('.husky', '_')) {
    return null;
  }
  // Never override a global, worktree, or command-scoped hook policy.
  const scoped = spawnSync('git', ['config', '--show-scope', '--get', 'core.hooksPath']);
  if (scoped.status !== 0 || !scoped.stdout.toString().startsWith('local\t')) {
    return blocked('core.hooksPath is not configured in local git config');
  }
  // Local config is shared by linked worktrees. Inspecting only this checkout
  // cannot establish whether the others have also migrated away from Husky.
  const worktrees = spawnSync('git', ['worktree', 'list', '--porcelain', '-z']);
  if (
    worktrees.status !== 0 ||
    worktrees.stdout
      .toString()
      .split('\0')
      .filter((field) => field.startsWith('worktree ')).length !== 1
  ) {
    return blocked('repository has multiple git worktrees sharing git config');
  }
  let hasCustomEntries = false;
  try {
    const huskyDir = join(location.toplevel, '.husky');
    const activeHooksDir = resolve(location.toplevel, normalized);
    // Husky ignores `.husky/_` in Git, so its files stay in existing clones. Only
    // unchanged generated files may go inactive without an explicit replacement.
    // An explicit replacement may stop custom checks, but must not bypass the
    // path/link protections or write through any of the old files.
    for (const directory of [huskyDir, join(huskyDir, '_')]) {
      const stats = lstatSync(directory, { throwIfNoEntry: false });
      if (!stats) {
        continue;
      }
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        return blocked('existing Husky directory contains unsupported links or nested directories');
      }
      for (const name of readdirSync(directory)) {
        if (directory === huskyDir && name === '_') {
          // Husky 9 selects `.husky/_`, so a path of `.husky` is not a setup that it left.
          hasCustomEntries ||= directory === activeHooksDir;
          continue;
        }
        const path = join(directory, name);
        const entry = lstatSync(path);
        if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink > 1) {
          return blocked(
            'existing Husky directory contains unsupported links or nested directories',
          );
        }
        hasCustomEntries ||= directory === huskyDir || !isGeneratedHuskyFile(path);
      }
    }
  } catch {
    return blocked('existing Husky directory contains unsupported links or nested directories');
  }
  // A dispatcher alone is not evidence of a completed migration.
  const targetDirLabel = displayHooksDir(location);
  if (
    !SUPPORTED_GIT_HOOK_NAMES.some((hook) =>
      lstatSync(join(location.baseDir, location.dir, hook), { throwIfNoEntry: false })?.isFile(),
    )
  ) {
    return blocked(
      `no hook scripts found in ${targetDirLabel} yet (add ${targetDirLabel}/pre-commit or other migrated hooks first)`,
    );
  }
  if (!existsSync(join(location.toplevel, 'package.json'))) {
    return blocked('package.json not found at repository root');
  }
  try {
    // Include ancestor manifests when hooks are configured from a workspace package.
    const relativeBase = relative(location.toplevel, location.baseDir);
    let currentDirectory = location.toplevel;
    const directories = [currentDirectory];
    for (const segment of relativeBase.split(sep).filter(Boolean)) {
      currentDirectory = join(currentDirectory, segment);
      directories.push(currentDirectory);
    }
    for (const directory of directories) {
      const manifest = join(directory, 'package.json');
      if (!existsSync(manifest)) {
        continue;
      }
      const pkg = readJsonFile(manifest);
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
        return blocked('could not read package.json to verify Husky was removed');
      }
      if ('husky' in pkg) {
        return blocked(
          'package.json still references "husky" (remove husky from dependencies, config, and scripts first)',
        );
      }
      for (const key of [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
      ]) {
        const dependencies = pkg[key];
        if (dependencies && typeof dependencies === 'object' && 'husky' in dependencies) {
          return blocked(
            'package.json still references "husky" (remove husky from dependencies, config, and scripts first)',
          );
        }
      }
      if (
        pkg.scripts &&
        typeof pkg.scripts === 'object' &&
        Object.values(pkg.scripts).some(
          (script) => typeof script === 'string' && /\bhusky\b/.test(script),
        )
      ) {
        return blocked(
          'package.json still references "husky" (remove husky from dependencies, config, and scripts first)',
        );
      }
    }
  } catch {
    // Unreadable or invalid manifests are not evidence that Husky was removed.
    return blocked('could not read package.json to verify Husky was removed');
  }
  if (replaceHusky) {
    return { kind: 'explicit' };
  }
  return hasCustomEntries ? { kind: 'non-empty' } : { kind: 'automatic' };
}

function unsetScopedHooksPath(scope: 'local' | 'worktree'): InstallResult | null {
  const result = spawnSync('git', ['config', `--${scope}`, '--unset-all', 'core.hooksPath']);
  if (result.status === null || result.status === undefined) {
    return { message: 'git command not found', isError: true };
  }
  // status 5 = key not found at that scope
  if (result.status !== 0 && result.status !== 5) {
    return {
      message: result.stderr?.toString().trim() || `failed to unset ${scope} core.hooksPath`,
      isError: true,
    };
  }
  return null;
}

/**
 * Unset core.hooksPath only at scopes that actually point at our dispatcher.
 *
 * Must not touch a foreign value at another scope (e.g. local still `.husky/_`
 * while worktree holds the Vite+ target).
 */
function unsetOwnedHooksPath(target: string): InstallResult | null {
  const toplevel = getGitToplevel();
  if (typeof toplevel !== 'string') {
    return toplevel;
  }

  for (const scope of ['local', 'worktree'] as const) {
    const scopedPath = getScopedHooksPath(scope);
    if (!scopedPath || !hooksPathsEqual(scopedPath, target, toplevel)) {
      continue;
    }
    const unsetError = unsetScopedHooksPath(scope);
    if (unsetError) {
      return unsetError;
    }
  }

  const finalPath = getEffectiveHooksPath();
  if (finalPath && hooksPathsEqual(finalPath, target, toplevel)) {
    return {
      message: `could not unset core.hooksPath (still "${finalPath}"); remove it with git config --unset core.hooksPath`,
      isError: true,
    };
  }

  return null;
}

export interface InstallOptions {
  /**
   * When true, ignore a user-disabled preference (used by `vp hooks enable`,
   * and by `vp config` after it has checked the preference itself).
   * Still honors `VP_GIT_HOOKS=0` / `HUSKY=0`.
   */
  ignoreUserPreference?: boolean;
  /** Location the caller already resolved for the same `dir`, to skip repeating the git lookups. */
  location?: HooksLocation;
  /** Explicitly replace a local Husky path after migrating project checks. */
  replaceHusky?: boolean;
}

export function isGitHooksEnvDisabled(): boolean {
  // VP_GIT_HOOKS is canonical; VITE_GIT_HOOKS remains for backwards compatibility.
  return (
    process.env.HUSKY === '0' ||
    process.env.VP_GIT_HOOKS === '0' ||
    process.env.VITE_GIT_HOOKS === '0'
  );
}

export function install(dir?: string, options: InstallOptions = {}): InstallResult {
  if (isGitHooksEnvDisabled()) {
    return { message: 'skip install (git hooks disabled)', isError: false };
  }
  if (!options.ignoreUserPreference && isHooksUserDisabled()) {
    return {
      message: 'skip install (hooks disabled; run `vp hooks enable` to re-enable)',
      isError: false,
    };
  }
  const location = options.location ?? resolveHooksLocation(dir);
  if ('isError' in location) {
    return location;
  }
  const unsafeInstallPath = findUnsafeHookInstallPath(location.baseDir, location.dir);
  if (unsafeInstallPath) {
    return { message: describeUnsafeHookInstallPath(unsafeInstallPath), isError: false };
  }

  if (options.replaceHusky) {
    const oldRoot = resolveHooksPath('.husky', location.toplevel);
    const targetRoot = resolveHooksPath(location.dir, location.baseDir);
    const relativeTarget = relative(oldRoot, targetRoot);
    if (
      !isAbsolute(relativeTarget) &&
      relativeTarget !== '..' &&
      !relativeTarget.startsWith(`..${sep}`)
    ) {
      return {
        message:
          'Husky replacement requires a hooks directory outside .husky to preserve old files',
        isError: true,
      };
    }
  }

  const internal = (x = '') => join(location.baseDir, location.dir, '_', x);
  // Read the effective value so a worktree-scoped setting cannot silently
  // override the local value we are about to write.
  const existingHooksPath = getEffectiveHooksPath();
  let replacement: HuskyReplacement = null;
  if (
    existingHooksPath &&
    !hooksPathsEqual(existingHooksPath, location.target, location.toplevel)
  ) {
    replacement = getHuskyReplacement(existingHooksPath, location, options.replaceHusky === true);
    if (
      replacement === null ||
      replacement.kind === 'non-empty' ||
      replacement.kind === 'blocked'
    ) {
      const guidance =
        replacement?.kind === 'non-empty'
          ? `. Vite+ hooks at ${displayHooksDir(location)} are not active. Migrate any custom Husky checks, then run \`vp hooks enable --replace-husky\` (with the same --hooks-dir if customized). Switching stops running hooks from "${existingHooksPath}"; the old files are preserved.`
          : replacement?.kind === 'blocked'
            ? `: ${replacement.reason}`
            : '';
      return {
        message: `core.hooksPath is already set to "${existingHooksPath}", skipping${guidance}`,
        isError: false,
      };
    }
  }

  rmSync(internal('husky.sh'), { force: true });
  mkdirSync(internal(), { recursive: true });
  writeFileSync(internal('.gitignore'), '*');
  writeGeneratedHookFile(internal('h'), hookScript(location.dir));
  for (const hook of SUPPORTED_GIT_HOOK_NAMES) {
    writeGeneratedHookFile(internal(hook), HOOK_STUB_SCRIPT);
  }
  const storeHooksPath = gitConfigSet('core.hooksPath', location.target);
  if (!storeHooksPath.ok) {
    return { message: storeHooksPath.error || 'failed to set core.hooksPath', isError: true };
  }

  // Persist enabled state + directory for later enable/disable/status.
  const clearDisabled = setHooksUserDisabled(false);
  if (!clearDisabled.ok) {
    return {
      message: clearDisabled.error || 'failed to clear hooks disabled preference',
      isError: true,
    };
  }
  const storeDir = setStoredHooksLocation(location.dir, location.prefix);
  if (!storeDir.ok) {
    return { message: storeDir.error || 'failed to store hooks directory', isError: true };
  }

  if (replacement?.kind === 'explicit') {
    return {
      message: `Git hook dispatcher installed at ${displayHooksDir(location)}/_. Replaced core.hooksPath "${existingHooksPath}". Old Husky files were preserved, but hooks from "${existingHooksPath}" no longer run. Custom checks must be migrated to ${displayHooksDir(location)}.`,
      isError: false,
    };
  }
  return { message: '', isError: false };
}

/**
 * Install (or refresh) the Vite+ hook dispatcher and mark hooks as enabled.
 * Clears a previous `vp hooks disable` preference.
 */
export function enable(dir?: string, options: { replaceHusky?: boolean } = {}): InstallResult {
  const location = resolveHooksLocation(dir);
  if ('isError' in location) {
    return location;
  }
  const result = install(dir, {
    ignoreUserPreference: true,
    replaceHusky: options.replaceHusky,
    location,
  });
  // Preserve errors, skip messages, and the explicit Husky replacement notice.
  if (result.isError || result.message) {
    return result;
  }
  return {
    message: `Git hook dispatcher installed at ${displayHooksDir(location)}/_`,
    isError: false,
  };
}

/**
 * Disable Vite+ hooks in this repo and tear down the dispatcher.
 *
 * - Persists the decision in local git config so `vp config` / prepare do not reinstall
 * - Unsets `core.hooksPath` only when it points at this project's dispatcher
 * - Removes the generated `<dir>/_` directory
 * - Leaves project-owned hooks, staged config, and package.json scripts alone
 */
export function disable(dir?: string): InstallResult {
  const location = resolveHooksLocation(dir, {
    unstoredPrefix: 'root',
    adoptEffectiveDispatcher: true,
  });
  if ('isError' in location) {
    return location;
  }
  const displayedDir = displayHooksDir(location);
  const internalDir = join(location.baseDir, location.dir, '_');
  const hasInternalDir = existsSync(internalDir);

  // Refuse unsafe trees before any git config mutation so we never leave a
  // partial teardown (hooksPath cleared but `_/` still present).
  if (hasInternalDir) {
    const unsafeInstallPath = findUnsafeHookInstallPath(location.baseDir, location.dir);
    if (unsafeInstallPath) {
      return {
        message: describeUnsafeHookInstallPath(unsafeInstallPath),
        isError: false,
      };
    }
  }

  const existingHooksPath = getEffectiveHooksPath();
  const ownsHooksPath =
    !!existingHooksPath && hooksPathsEqual(existingHooksPath, location.target, location.toplevel);
  const foreignHooksPath =
    !!existingHooksPath && !hooksPathsEqual(existingHooksPath, location.target, location.toplevel);

  const actions: Array<string> = [];
  const notes: Array<string> = [];

  // Persist preference *before* teardown so a later unset/rm failure still
  // blocks prepare / `vp config` from reinstalling the dispatcher.
  const pref = setHooksUserDisabled(true);
  if (!pref.ok) {
    return { message: pref.error || 'failed to persist hooks disabled preference', isError: true };
  }
  const storeDir = setStoredHooksLocation(location.dir, location.prefix);
  if (!storeDir.ok) {
    return { message: storeDir.error || 'failed to store hooks directory', isError: true };
  }
  actions.push('recorded disable preference (local git config)');

  // Always inspect each scope. A foreign worktree value can hide an owned
  // local path; leaving that local value behind would come back if the
  // worktree override is later removed.
  const unsetError = unsetOwnedHooksPath(location.target);
  if (unsetError) {
    return {
      message: `${unsetError.message}; disable preference was recorded (local git config). Run \`vp hooks enable\` to clear it, or \`git config --local --unset vp.hooks.disabled\``,
      isError: true,
    };
  }
  if (ownsHooksPath) {
    actions.push(`unset core.hooksPath (was "${existingHooksPath}")`);
  } else if (foreignHooksPath) {
    notes.push(
      `core.hooksPath is set to "${existingHooksPath}" (not Vite+ dispatcher "${location.target}"), left unchanged`,
    );
  }

  // A mistyped --hooks-dir can point at a user's own `_` directory.
  if (hasInternalDir && isVitePlusDispatcherScript(internalDir)) {
    rmSync(internalDir, { recursive: true, force: true });
    actions.push(`removed ${displayedDir}/_`);
  }

  const summary = `Git hooks disabled: ${actions.join('; ')}. Project-owned hooks under ${displayedDir}/ and staged config were left unchanged. Run \`vp hooks enable\` to re-enable.`;
  if (notes.length > 0) {
    return { message: `${summary} ${notes.join('; ')}.`, isError: false };
  }
  return { message: summary, isError: false };
}

/**
 * Report whether Vite+ hooks are set up, disabled by preference, and active.
 */
export function status(dir?: string): InstallResult & { status?: HooksStatus } {
  const { location, storedDir, effectiveHooksPath } = resolveHooksLocationWithConfig(dir, {
    unstoredPrefix: 'root',
    adoptEffectiveDispatcher: true,
  });
  if ('isError' in location) {
    return location;
  }
  const hooksDir = displayHooksDir(location);
  const existingHooksPath = effectiveHooksPath ?? getEffectiveHooksPath();
  const userDisabled = isHooksUserDisabled();
  const dispatcherInstalled = isVitePlusDispatcherScript(join(location.baseDir, location.dir, '_'));
  const ownsHooksPath =
    !!existingHooksPath && hooksPathsEqual(existingHooksPath, location.target, location.toplevel);

  let projectHooks: Array<string> = [];
  const hooksDirPath = join(location.baseDir, location.dir);
  if (existsSync(hooksDirPath)) {
    try {
      projectHooks = readdirSync(hooksDirPath, { withFileTypes: true })
        .filter((entry) => entry.isFile() && SUPPORTED_GIT_HOOK_NAMES.includes(entry.name))
        .map((entry) => entry.name)
        .toSorted();
    } catch {
      projectHooks = [];
    }
  }

  // Preference is the stored user decision, not runtime activity.
  // - disabled (local): user ran `vp hooks disable`
  // - enabled: enable ran (or hooks are currently owned/installed)
  // - not set: no disable preference and no evidence of a prior enable
  const preferenceDir = !userDisabled && storedDir === undefined ? getStoredHooksDir() : storedDir;
  const preferenceLabel = userDisabled
    ? 'disabled (local)'
    : preferenceDir || dispatcherInstalled || ownsHooksPath
      ? 'enabled'
      : 'not set';
  const hooksPathLabel = existingHooksPath || '(unset)';
  const ownership = !existingHooksPath
    ? ''
    : ownsHooksPath
      ? ' (Vite+ dispatcher)'
      : ' (not Vite+ dispatcher)';
  const dispatcherLabel = dispatcherInstalled ? 'installed' : 'missing';
  const projectHooksLabel = projectHooks.length > 0 ? projectHooks.join(', ') : '(none)';

  const lines = [
    `Preference:     ${preferenceLabel}`,
    `Hooks dir:      ${hooksDir}`,
    `core.hooksPath: ${hooksPathLabel}${ownership}`,
    `Dispatcher:     ${dispatcherLabel} (${hooksDir}/_)`,
    `Project hooks:  ${projectHooksLabel}`,
  ];

  const hooksStatus: HooksStatus = {
    hooksDir,
    userDisabled,
    hooksPath: existingHooksPath || null,
    ownsHooksPath,
    dispatcherInstalled,
    projectHooks,
    lines,
  };

  return {
    message: lines.join('\n'),
    isError: false,
    status: hooksStatus,
  };
}
