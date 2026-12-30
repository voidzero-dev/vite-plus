// Local npm registry for testing Vite+ installs against the checkout.
//
// Serves locally packed packages (vite-plus, @voidzero-dev/vite-plus-core,
// or any other tgz) as single-version packuments behind a real registry HTTP
// interface, and proxies everything else upstream. Package managers then
// install the checkout's own version even when it is not published on npm,
// with no `file:` specs, pkg.pr.new publish, or registry-bridge round-trip.
//
// Runs directly with `node` (erasable-syntax TypeScript, no loader needed).
//
// Used by:
// - PTY snapshot tests: the runner packs the checkout once per run and starts
//   a registry for cases with `local-registry = true`. Fixtures may provide a
//   `./mock-manifest.json` (keyed by URL path, e.g. `"@your-org/create"`) and
//   `./tarballs/<name>` in their case directory (the `create_org_*` cases).
//   `./mock-publish-times.json` maps a package, or a scope such as `@org/*`, to
//   the publish time of all its upstream versions, for release-age gates.
// - ecosystem e2e: `patch-project.ts` serves the e2e tgz artifacts with
//   `--packages-dir` so `vp migrate` / `vp install` resolve the local build
//   through the standard registry code paths.
// - local development: run `vp migrate` / `vp create` against the checkout
//   from any project directory without publishing anything:
//     node <repo>/packages/tools/src/local-npm-registry.ts --pack -- vp migrate --no-interactive
//   or keep a server running and export the printed env for repeated runs:
//     node <repo>/packages/tools/src/local-npm-registry.ts --pack --serve
//
// Usage:
//   node local-npm-registry.ts [--packages-dir <dir>] [--pack] [--serve] [-- <command> [args...]]
//   node local-npm-registry.ts --pack-to <dir>
//   node local-npm-registry.ts --ps | --kill
//
//   --packages-dir <dir>  serve every *.tgz in <dir> (defaults to
//                         $SNAP_LOCAL_VP_PACKAGES_DIR when set)
//   --pack                pack the checkout's vite-plus and
//                         @voidzero-dev/vite-plus-core into a temp dir first
//   --pack-to <dir>       pack the checkout packages into <dir> and exit
//                         (no server); the snapshot runner packs once per run
//   --serve               keep the server running and print the registry URL
//                         and env exports instead of wrapping a command
//   --snapshot-cache <dir> share successful upstream GETs for one snapshot run
//   --isolated-cache      serve sandboxed evals with a temporary cache and
//                         restrict downloads to the configured registry origin
//   --prewarm <url>      download an archive into --snapshot-cache, then exit
//   --prewarm-manifest <file> prepare the runner's JSON array of archive URLs
//   --snapshot-fixtures <dir> serve recorded manifest.json and tarballs/ data
//   --snapshot-runner    wrap a test runner with a shared registry; the runner
//                         still gives each case its own package-manager caches
//   --request-log <file>  write registry request events as JSON lines
//   --live                bypass shared fixtures and response storage for measurement
//   --ps                  list running local registry processes
//   --kill                kill them all and remove their leftover temp caches

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { Agent as HttpsAgent, get as httpsGet, request as httpsRequest } from 'node:https';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import type { JsonObject, JsonValue } from '../../cli/src/utils/json-value.ts';
import {
  isObjectValue,
  isStringRecord,
  parseJsonObject,
  parseJsonValue,
} from '../../cli/src/utils/json-value.ts';
import { exitCodeFromClose } from './exit-code.ts';
import { packLocalVitePlusPackages } from './pack-local-vite-plus.ts';
import { RegistryCache, rewriteTarballs, upstreamUrl } from './registry-cache.ts';

interface PackageManifest extends JsonObject {
  name: string;
  version: string;
}

const args = process.argv.slice(2);
const separatorIndex = args.indexOf('--');
const flags = separatorIndex === -1 ? args : args.slice(0, separatorIndex);
const command = separatorIndex === -1 ? [] : args.slice(separatorIndex + 1);

let packagesDir = process.env.SNAP_LOCAL_VP_PACKAGES_DIR;
let pack = false;
let packTo: string | undefined;
let serve = false;
let snapshotRunner = false;
let snapshotCacheDir: string | undefined;
let isolatedCache = false;
let prewarmUrl: string | undefined;
let prewarmManifest: string | undefined;
let snapshotFixtures: string | undefined;
let requestLog: string | undefined;
let live = false;
let listProcesses = false;
let killProcesses = false;
for (let i = 0; i < flags.length; i++) {
  if (flags[i] === '--packages-dir' && flags[i + 1]) {
    packagesDir = flags[++i];
  } else if (flags[i] === '--pack') {
    pack = true;
  } else if (flags[i] === '--pack-to' && flags[i + 1]) {
    packTo = flags[++i];
  } else if (flags[i] === '--snapshot-cache' && flags[i + 1]) {
    snapshotCacheDir = flags[++i];
  } else if (flags[i] === '--isolated-cache') {
    isolatedCache = true;
  } else if (flags[i] === '--prewarm' && flags[i + 1]) {
    prewarmUrl = flags[++i];
  } else if (flags[i] === '--prewarm-manifest' && flags[i + 1]) {
    prewarmManifest = flags[++i];
  } else if (flags[i] === '--snapshot-fixtures' && flags[i + 1]) {
    snapshotFixtures = flags[++i];
  } else if (flags[i] === '--request-log' && flags[i + 1]) {
    requestLog = flags[++i];
  } else if (flags[i] === '--live') {
    live = true;
  } else if (flags[i] === '--serve') {
    serve = true;
  } else if (flags[i] === '--snapshot-runner') {
    snapshotRunner = true;
  } else if (flags[i] === '--ps') {
    listProcesses = true;
  } else if (flags[i] === '--kill') {
    killProcesses = true;
  } else {
    console.error(`local-npm-registry: unknown option ${flags[i]}`);
    process.exit(2);
  }
}

if (isolatedCache && (!serve || snapshotCacheDir)) {
  console.error('local-npm-registry: --isolated-cache requires --serve without --snapshot-cache');
  process.exit(2);
}
if (snapshotRunner) {
  if (serve || packTo || command.length === 0) {
    console.error('local-npm-registry: --snapshot-runner requires a command after --');
    process.exit(2);
  }
  if (['live', 'direct'].includes(process.env.VP_SNAP_REGISTRY_MODE ?? '')) {
    live = true;
  }
}
if (requestLog) {
  mkdirSync(path.dirname(requestLog), { recursive: true });
}

if (prewarmUrl || prewarmManifest) {
  if (
    !snapshotCacheDir ||
    command.length ||
    serve ||
    snapshotRunner ||
    pack ||
    packTo ||
    (prewarmUrl && prewarmManifest)
  ) {
    console.error(
      'local-npm-registry: prewarming requires --snapshot-cache, one input, and no runner command',
    );
    process.exit(2);
  }
  // A large archive can take longer than the normal per-request budget.
  // Prepare it once before eight test workers start their command timers.
  const urls: unknown = prewarmManifest
    ? JSON.parse(await readFile(prewarmManifest, 'utf8'))
    : [prewarmUrl];
  if (!Array.isArray(urls) || urls.some((url) => typeof url !== 'string')) {
    throw new Error('local-npm-registry: prewarm manifest must be a JSON array of archive URLs');
  }
  const cache = new RegistryCache(snapshotCacheDir, { logFile: requestLog, timeoutMs: 180_000 });
  for (const url of new Set<string>(urls)) {
    await cache.prewarm(url);
  }
  process.exit(0);
}

// `--ps` / `--kill`: troubleshoot registry processes left behind by
// interrupted runs (the wrapper and --serve clean up after themselves, but a
// hard kill skips the handlers). A registry process is a `node` executable
// running this script; requiring `node` as the executing binary (start of
// the command line or preceded by a path separator) keeps shells whose
// command STRING merely mentions the script (`sh -c 'node ...'`, this very
// invocation's pnpm wrapper) out of the kill list.
const REGISTRY_PROCESS_RE = /(^|[/\\])node(\.exe)?['"]?\s[^\n]*local-npm-registry\.ts/;

function findRegistryProcesses(): Array<{ pid: number; command: string }> {
  const result =
    process.platform === 'win32'
      ? spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            'Get-CimInstance Win32_Process -Filter "Name = \'node.exe\'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }',
          ],
          { encoding: 'utf8' },
        )
      : spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
  return (result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .map((line) => {
      const space = line.indexOf(' ');
      return { pid: Number(line.slice(0, space)), command: line.slice(space + 1).trim() };
    })
    .filter(
      ({ pid, command: cmd }) =>
        Number.isFinite(pid) && pid !== process.pid && REGISTRY_PROCESS_RE.test(cmd),
    );
}

if (listProcesses || killProcesses) {
  const processes = findRegistryProcesses();
  const lines = processes.map(
    ({ pid, command: cmd }) => `${killProcesses ? 'killed ' : ''}${pid} ${cmd}`,
  );
  if (processes.length === 0) {
    lines.push('No local registry processes running');
  }
  if (killProcesses) {
    for (const { pid } of processes) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    let removed = 0;
    for (const entry of readdirSync(tmpdir())) {
      if (entry.startsWith('vp-local-registry-')) {
        rmSync(path.join(tmpdir(), entry), { recursive: true, force: true });
        removed++;
      }
    }
    lines.push(`Removed ${removed} leftover temp cache dir(s)`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  process.exit(0);
}

// The script lives at `packages/tools/src/`, so the repo root is three up.
const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');

// `--pack-to <dir>`: pack the checkout packages into <dir> and exit, without
// serving. The PTY snapshot runner calls this once per run, then points each
// case's `--serve` registry at the shared dir via SNAP_LOCAL_VP_PACKAGES_DIR.
if (packTo) {
  await packLocalVitePlusPackages(repoRoot, packTo);
  process.exit(0);
}

if (!serve && command.length === 0) {
  console.error(
    'usage: node local-npm-registry.ts [--packages-dir <dir>] [--pack | --pack-to <dir>] [--serve] [-- <command> [args...]] | --ps | --kill',
  );
  process.exit(2);
}

// Tracked so the normal cleanup paths remove the packed tarballs; a hard
// kill leaves it behind, which `--kill` sweeps up with the other
// vp-local-registry-* leftovers.
let packedDir: string | undefined;
if (pack && !packagesDir) {
  packedDir = mkdtempSync(path.join(tmpdir(), 'vp-local-registry-pack-'));
  await packLocalVitePlusPackages(repoRoot, packedDir);
  packagesDir = packedDir;
}

const fixtureManifest = existsSync('./mock-manifest.json')
  ? parseJsonObject(readFileSync('./mock-manifest.json', 'utf8'))
  : {};

const publishTimes = existsSync('./mock-publish-times.json')
  ? parseJsonObject(readFileSync('./mock-publish-times.json', 'utf8'))
  : {};

const sharedManifest: JsonObject = {};
if (snapshotFixtures) {
  // Authored packages have no public-registry counterpart. Keep them available
  // in comparison modes; only published recordings are disabled by --live.
  for (const filename of live
    ? ['local/manifest.json']
    : ['manifest.json', 'local/manifest.json']) {
    Object.assign(
      sharedManifest,
      parseJsonObject(readFileSync(path.join(snapshotFixtures, filename), 'utf8')),
    );
  }
}
const manifest = { ...sharedManifest, ...fixtureManifest };

// Proxy through the configured registry (the project's `.npmrc` in cwd, then
// the user's `~/.npmrc`, e.g. a local mirror) when there is one, so runs stay
// as fast as direct installs and projects that rely on a custom registry keep
// resolving from it. CI has no registry config and uses npmjs. Deliberately
// reads only `.npmrc` files and NOT registry env vars (unlike the CLI's
// getNpmRegistry): a leftover NPM_CONFIG_REGISTRY export from a previous
// `--serve` session would otherwise become this server's own upstream (the
// https-only guard below rejects such http URLs for the same reason).
// Known out-of-scope for this test tool: HTTP(S)_PROXY tunneling and
// authenticated upstream registries; the environments it serves (repo CI and
// local dev) need neither.
function resolveUpstreamRegistry(): string {
  for (const npmrcPath of [path.resolve('.npmrc'), path.join(homedir(), '.npmrc')]) {
    try {
      const npmrc = readFileSync(npmrcPath, 'utf8');
      const registryLine = npmrc.split('\n').find((line) => line.trim().startsWith('registry='));
      const registry = registryLine?.split('=')[1]?.trim().replace(/\/+$/, '');
      // The proxy fetches with node:https, so only accept https upstreams.
      if (registry?.startsWith('https://')) {
        return registry;
      }
    } catch {
      // no such .npmrc: try the next one
    }
  }
  return 'https://registry.npmjs.org';
}

const UPSTREAM_REGISTRY = resolveUpstreamRegistry();
const allowedOrigin = isolatedCache ? new URL(UPSTREAM_REGISTRY).origin : undefined;
if (isolatedCache) {
  // Only the registry writes this cache. Remove it on shutdown, including
  // SIGTERM from the eval runner, without touching shared snapshot caches.
  const directory = mkdtempSync(path.join(tmpdir(), 'vp-local-registry-eval-'));
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
  snapshotCacheDir = directory;
}
const snapshotCache = snapshotCacheDir
  ? new RegistryCache(snapshotCacheDir, { enabled: !live, logFile: requestLog, allowedOrigin })
  : undefined;

// Reuse upstream connections: an install fetches hundreds of packuments, and
// a fresh TLS handshake per request multiplies into minutes of overhead.
const upstreamAgent = new HttpsAgent({ keepAlive: true, maxSockets: 64 });

interface LocalPackageTarball {
  manifest: PackageManifest;
  readme?: string;
  readmeFilename?: string;
}

function readNullTerminatedUtf8(buf: Buffer, start: number, end: number): string {
  const raw = buf.subarray(start, end);
  const nulIndex = raw.indexOf(0);
  return (nulIndex === -1 ? raw : raw.subarray(0, nulIndex)).toString('utf8');
}

function getTopLevelPackageFilename(entryName: string): string | null {
  const normalized = entryName.startsWith('./') ? entryName.slice(2) : entryName;
  if (!normalized.startsWith('package/')) {
    return null;
  }
  const filename = normalized.slice('package/'.length);
  return filename.includes('/') ? null : filename;
}

function parseTarOctalSize(raw: Buffer, sourcePath: string): number {
  const nulIndex = raw.indexOf(0);
  const slice = nulIndex === -1 ? raw : raw.subarray(0, nulIndex);
  let start = 0;
  let end = slice.length;
  while (start < end && slice[start] === 0x20) {
    start++;
  }
  while (end > start && slice[end - 1] === 0x20) {
    end--;
  }
  if (start === end) {
    throw new Error(`Invalid tar entry size in ${sourcePath}`);
  }
  let size = 0;
  for (let i = start; i < end; i++) {
    const byte = slice[i];
    if (byte < 0x30 || byte > 0x37) {
      throw new Error(`Invalid tar entry size in ${sourcePath}`);
    }
    size = size * 8 + (byte - 0x30);
    if (!Number.isSafeInteger(size)) {
      throw new Error(`Invalid tar entry size in ${sourcePath}`);
    }
  }
  return size;
}

// Minimal ustar walk. The manifest and README are always top-level entries
// under `package/` in a pnpm-packed tarball, so long-name (pax header)
// handling is unnecessary.
function readLocalPackageFromTarball(tgzBytes: Buffer, sourcePath: string): LocalPackageTarball {
  const tar = gunzipSync(tgzBytes);
  let offset = 0;
  let pkg: PackageManifest | undefined;
  let readme: string | undefined;
  let readmeFilename: string | undefined;

  while (offset + 512 <= tar.length) {
    const rawName = readNullTerminatedUtf8(tar, offset, offset + 100);
    if (!rawName) {
      break; // end-of-archive marker
    }
    const isUstar = tar.subarray(offset + 257, offset + 263).toString('ascii') === 'ustar\0';
    const prefix = isUstar ? readNullTerminatedUtf8(tar, offset + 345, offset + 500) : '';
    const entryName = prefix ? `${prefix}/${rawName}` : rawName;
    const typeFlag = tar[offset + 156];
    const isRegularFile = typeFlag === 0 || typeFlag === 0x30;
    const size = parseTarOctalSize(tar.subarray(offset + 124, offset + 136), sourcePath);
    const contentStart = offset + 512;
    const contentEnd = contentStart + size;
    const nextOffset = contentStart + Math.ceil(size / 512) * 512;
    if (contentEnd > tar.length || nextOffset <= offset) {
      throw new Error(`Invalid tar entry size in ${sourcePath}`);
    }

    if (isRegularFile) {
      const filename = getTopLevelPackageFilename(entryName);
      if (filename === 'package.json' && pkg === undefined) {
        const parsed = parseJsonObject(tar.subarray(contentStart, contentEnd).toString('utf8'));
        if (typeof parsed.name !== 'string' || typeof parsed.version !== 'string') {
          throw new Error(`Invalid package manifest in ${sourcePath}`);
        }
        pkg = { ...parsed, name: parsed.name, version: parsed.version };
      } else if (
        filename !== null &&
        filename.toLowerCase() === 'readme.md' &&
        readme === undefined
      ) {
        readme = tar.subarray(contentStart, contentEnd).toString('utf8');
        readmeFilename = filename;
      }
    }

    if (pkg !== undefined && readme !== undefined) {
      break;
    }
    offset = nextOffset;
  }

  if (!pkg) {
    throw new Error(`package/package.json not found in ${sourcePath}`);
  }
  return readme !== undefined && readmeFilename !== undefined
    ? { manifest: pkg, readme, readmeFilename }
    : { manifest: pkg };
}

interface Packument extends JsonObject {
  name: string;
  'dist-tags': Record<string, string>;
  versions: JsonObject;
  time: JsonObject;
  readme?: string;
  readmeFilename?: string;
}

function parsePackument(text: string): Packument | null {
  const data = parseJsonObject(text);
  if (
    typeof data.name !== 'string' ||
    !isStringRecord(data['dist-tags']) ||
    !isObjectValue(data.versions)
  ) {
    return null;
  }
  const { readme, readmeFilename, ...rest } = data;
  const packument: Packument = {
    ...rest,
    name: data.name,
    'dist-tags': data['dist-tags'],
    versions: data.versions,
    time: isObjectValue(data.time) ? data.time : {},
  };
  if (typeof readme === 'string') {
    packument.readme = readme;
  }
  if (typeof readmeFilename === 'string') {
    packument.readmeFilename = readmeFilename;
  }
  return packument;
}

const localTarballs = new Map<string, string>(); // tarball basename -> absolute path
const localPackuments = new Map<string, Packument>(); // package name -> local-only packument
// Far in the past so package-manager minimum-release-age gates never
// quarantine the locally served versions.
const LOCAL_PACKAGE_TIME = '2020-01-01T00:00:00.000Z';
const VITE_PLUS_PLATFORM_PACKAGE_PREFIX = '@voidzero-dev/vite-plus-cli-';
const SLSA_PROVENANCE_V1 = 'https://slsa.dev/provenance/v1';
let localPackagesLoaded = false;
function loadLocalPackages(): void {
  if (!packagesDir || localPackagesLoaded) {
    return;
  }
  for (const basename of readdirSync(packagesDir)) {
    if (!basename.endsWith('.tgz')) {
      continue;
    }
    const tgzPath = path.join(packagesDir, basename);
    const bytes = readFileSync(tgzPath);
    const { manifest: pkg, readme, readmeFilename } = readLocalPackageFromTarball(bytes, tgzPath);
    const readmeMetadata =
      readme !== undefined && readmeFilename !== undefined ? { readme, readmeFilename } : {};
    localTarballs.set(basename, tgzPath);
    localPackuments.set(pkg.name, {
      name: pkg.name,
      'dist-tags': { latest: pkg.version },
      ...readmeMetadata,
      versions: {
        [pkg.version]: {
          ...pkg,
          ...readmeMetadata,
          dist: {
            tarball: `{REGISTRY}/${pkg.name}/-/${basename}`,
            // Integrity over the exact bytes served, so every package manager
            // that verifies it (npm, pnpm, yarn, bun) gets a match.
            integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
            shasum: createHash('sha1').update(bytes).digest('hex'),
            // Supply the provenance metadata that npm adds to published platform
            // packages so local test tarballs pass the installer check.
            ...(pkg.name.startsWith(VITE_PLUS_PLATFORM_PACKAGE_PREFIX) && {
              attestations: {
                provenance: {
                  predicateType: SLSA_PROVENANCE_V1,
                },
              },
            }),
          },
        },
      },
      time: {
        created: LOCAL_PACKAGE_TIME,
        modified: LOCAL_PACKAGE_TIME,
        [pkg.version]: LOCAL_PACKAGE_TIME,
      },
    });
  }
  localPackagesLoaded = true;
}
// A snapshot wrapper starts before nextest workers prepare the archives. The
// runner validates them under its package lock before making any requests.
if (!snapshotRunner) {
  loadLocalPackages();
}

/** Give each version the time from the fixture's `mock-publish-times.json`, if it sets one. */
function mockPublishTimes(name: string, response: JsonValue): JsonValue {
  const publishTime = publishTimes[name] ?? publishTimes[`${name.split('/')[0]}/*`];
  if (publishTime === undefined || !isObjectValue(response)) {
    return response;
  }
  // The short metadata has no `time`. pnpm reads `modified` there, and an old date ends its check.
  const mocked: JsonObject = { ...response, modified: publishTime };
  if (isObjectValue(response.time)) {
    mocked.time = Object.fromEntries(
      Object.keys(response.time).map((version) => [version, publishTime]),
    );
  }
  return mocked;
}

// Serialize a manifest/packument with its `{REGISTRY}` placeholders (only our
// local tarball URLs carry them) pointed at the live server address.
function serializeForRegistry(value: unknown, registry: string): string {
  const serialized = JSON.stringify(value).replaceAll('{REGISTRY}', registry);
  return snapshotCache
    ? JSON.stringify(rewriteTarballs(JSON.parse(serialized), registry))
    : serialized;
}

function fetchUpstreamPackument(name: string): Promise<Packument | null> {
  return new Promise((resolve) => {
    httpsGet(
      `${UPSTREAM_REGISTRY}/${name.replace('/', '%2F')}`,
      { headers: { accept: 'application/json', 'accept-encoding': 'gzip' }, agent: upstreamAgent },
      (upstream) => {
        if (upstream.statusCode !== 200) {
          upstream.resume();
          resolve(null);
          return;
        }
        const chunks: Array<Buffer> = [];
        upstream.on('data', (chunk: Buffer) => chunks.push(chunk));
        upstream.on('error', () => resolve(null));
        upstream.on('end', () => {
          try {
            const body = Buffer.concat(chunks);
            const json = upstream.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
            resolve(parsePackument(json.toString()));
          } catch {
            resolve(null);
          }
        });
      },
    ).on('error', () => resolve(null));
  });
}

// Serve local packages as an overlay on the real upstream packument (like the
// production registry bridge): upstream versions, times, and dist-tags stay
// visible, the local version is injected (winning over a published version
// with the same number), and `latest` points at it. Projects that already
// reference PUBLISHED Vite+ versions in their committed lockfiles (ecosystem
// repos on a previous release) can then still verify those entries, e.g.
// pnpm's time-based resolution policies need `time` for every lockfile entry.
// Falls back to the local-only packument when upstream is unreachable or the
// package has never been published.
const mergedPackuments = new Map<string, Packument>();

async function resolveLocalPackument(name: string): Promise<Packument> {
  const local = localPackuments.get(name);
  if (!local) {
    throw new Error(`Missing local packument for ${name}`);
  }
  const cached = mergedPackuments.get(name);
  if (cached) {
    return cached;
  }
  const upstream = snapshotCache
    ? await snapshotCache
        .get(`${UPSTREAM_REGISTRY}/${name.replace('/', '%2F')}`, 'application/json')
        .then((response) =>
          response.status === 200 ? parsePackument(response.body.toString()) : null,
        )
        .catch(() => null)
    : await fetchUpstreamPackument(name);
  const localVersion = local['dist-tags'].latest;
  const merged: Packument = upstream
    ? {
        ...upstream,
        name,
        'dist-tags': { ...upstream['dist-tags'], ...local['dist-tags'] },
        versions: { ...upstream.versions, ...local.versions },
        // Keep upstream created/modified; only the local version's publish
        // time is ours.
        time: { ...local.time, ...upstream.time, [localVersion]: LOCAL_PACKAGE_TIME },
      }
    : local;
  if (upstream && local.readme !== undefined) {
    merged.readme = local.readme;
    if (local.readmeFilename !== undefined) {
      merged.readmeFilename = local.readmeFilename;
    } else {
      delete merged.readmeFilename;
    }
  }
  mergedPackuments.set(name, merged);
  return merged;
}

function resolveLocalVersion(key: string): JsonValue | undefined {
  const separator = key.lastIndexOf('/');
  if (separator === -1) {
    return undefined;
  }
  const name = key.slice(0, separator);
  const specifier = key.slice(separator + 1);
  const packument = localPackuments.get(name) ?? manifest[name];
  if (!isObjectValue(packument) || !isObjectValue(packument.versions)) {
    return undefined;
  }
  const tags = packument['dist-tags'];
  const tag = isObjectValue(tags) ? tags[specifier] : undefined;
  return packument.versions[typeof tag === 'string' ? tag : specifier];
}

// Stream the upstream response byte-for-byte. Unlike `fetch`, `https` does not
// auto-decompress, so the tarball reaches the client exactly as the registry
// served it (content-encoding and all). bun verifies tarball integrity and
// rejects any re-encoded body, so faithful streaming is what lets bun installs
// work through the proxy (pnpm fetches tarballs from the upstream URL directly,
// so it was never affected).
function copyHeaders(
  from: IncomingMessage['headers'],
  to: OutgoingHttpHeaders,
  names: ReadonlyArray<string>,
): void {
  for (const name of names) {
    if (from[name] !== undefined) {
      to[name] = from[name];
    }
  }
}

function proxyToUpstream(req: IncomingMessage, res: ServerResponse): void {
  // Stream errors can fire after headers are already sent (e.g. the upstream
  // connection resets mid-tarball), so guard against a second writeHead.
  const fail = (error: Error) => {
    if (!res.headersSent) {
      res.writeHead(502);
    }
    res.end(`proxy error: ${error.message}`);
  };
  // Forward the original method and body: npm-based clients POST to registry
  // endpoints too (e.g. the audit bulk advisories). The body can only be
  // streamed into the FIRST upstream request, so redirects are followed only
  // for body-less methods; a redirect on anything else is forwarded to the
  // client as-is (its `location` header survives below).
  const method = req.method ?? 'GET';
  snapshotCache?.record('request', `${UPSTREAM_REGISTRY}${req.url ?? '/'}`);
  const bodyless = method === 'GET' || method === 'HEAD';
  const fetchUrl = (url: string, redirectsLeft: number) => {
    if (allowedOrigin && new URL(url).origin !== allowedOrigin) {
      fail(new Error('Request outside the configured registry origin'));
      return;
    }
    // Tarballs: `accept-encoding: identity` keeps mirrors/CDNs from wrapping
    // them in an extra content-encoding layer, which some package managers
    // cannot unwrap when verifying/extracting. Metadata: honor the client's
    // own accept-encoding: the body is streamed through verbatim with its
    // content-encoding header, so it must be exactly what the client can
    // decode (package managers ask for gzip, which keeps huge packuments like
    // vite/typescript fast; vp's Rust registry client asks for identity).
    const headers: OutgoingHttpHeaders = {
      accept: req.headers.accept ?? 'application/json',
      'accept-encoding': req.url?.endsWith('.tgz')
        ? 'identity'
        : (req.headers['accept-encoding'] ?? 'identity'),
    };
    copyHeaders(req.headers, headers, ['content-type', 'content-length', 'content-encoding']);
    snapshotCache?.record('upstream', url);
    const upstreamRequest = httpsRequest(
      url,
      { method, headers, agent: upstreamAgent },
      (upstream) => {
        const status = upstream.statusCode ?? 502;
        // Both draining a redirect and piping a response can emit stream errors.
        upstream.on('error', fail);
        const location = upstream.headers.location;
        if (status >= 300 && status < 400 && location) {
          // Isolated GETs and HEADs use RegistryCache. Never forward redirects
          // for other methods (such as npm audit's POST) to a sandboxed client.
          if (allowedOrigin) {
            upstream.resume();
            fail(new Error('Registry redirect refused'));
            return;
          }
          if (bodyless && redirectsLeft > 0) {
            upstream.resume();
            fetchUrl(new URL(location, url).href, redirectsLeft - 1);
            return;
          }
        }
        const responseHeaders: OutgoingHttpHeaders = {};
        // Forward `location` too, so a 3xx we stop following (or one with no
        // location to follow) still reaches the client with its redirect target.
        copyHeaders(upstream.headers, responseHeaders, [
          'content-type',
          'content-encoding',
          'content-length',
          'location',
        ]);
        // Default a missing content-type (parity with the prior fetch-based proxy)
        // so clients that key off it still recognize a proxied tarball.
        responseHeaders['content-type'] ??= 'application/octet-stream';
        res.writeHead(status, responseHeaders);
        upstream.pipe(res);
      },
    );
    upstreamRequest.on('error', fail);
    if (bodyless) {
      upstreamRequest.end();
    } else {
      req.pipe(upstreamRequest);
    }
  };
  fetchUrl(`${UPSTREAM_REGISTRY}${req.url ?? '/'}`, 5);
}

let requests = 0;
async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  // Tests of the CLI's own metadata cache must keep the registry URL fixed:
  // changing the origin selects a different product cache entry.
  if (req.url === '/-/vp-test/requests') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ requests }));
    return;
  }
  requests++;
  try {
    loadLocalPackages();
    const key = decodeURIComponent(req.url ?? '/').replace(/^\/+/, '');
    if (localPackuments.has(key) || Object.hasOwn(manifest, key)) {
      snapshotCache?.record('fixture', key);
      const address = server.address();
      const registry =
        address && typeof address !== 'string' ? `http://127.0.0.1:${address.port}` : '';
      const packument = localPackuments.has(key) ? await resolveLocalPackument(key) : manifest[key];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(serializeForRegistry(packument, registry));
      return;
    }
    const localVersion = resolveLocalVersion(key);
    if (localVersion) {
      snapshotCache?.record('fixture', key);
      const address = server.address();
      const registry =
        address && typeof address !== 'string' ? `http://127.0.0.1:${address.port}` : '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(serializeForRegistry(localVersion, registry));
      return;
    }
    const tarMatch = key.match(/\/-\/([^/]+\.tgz)$/);
    if (tarMatch) {
      try {
        // Async read: local tarballs run tens of MB, and a synchronous read
        // would stall the proxied requests of the same in-flight install.
        const candidates = [
          localTarballs.get(tarMatch[1]),
          path.resolve('./tarballs', tarMatch[1]),
        ];
        if (snapshotFixtures) {
          candidates.push(path.join(snapshotFixtures, 'local/tarballs', tarMatch[1]));
          if (!live) {
            candidates.push(path.join(snapshotFixtures, 'tarballs', tarMatch[1]));
          }
        }
        const localPath = candidates.find((candidate) => candidate && existsSync(candidate));
        if (localPath) {
          const bytes = await readFile(localPath);
          snapshotCache?.record('fixture', key);
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(bytes);
          return;
        }
      } catch {
        // fall through to proxy
      }
    }
    // Proxy anything we don't mock (pnpm/latest, tarball downloads for real
    // packages, etc.) to the upstream registry. Keeps the local packages in
    // charge while letting everything else (package-manager download, real
    // dependencies) resolve normally.
    if (snapshotCache && (req.method === 'GET' || req.method === 'HEAD')) {
      const response = await snapshotCache.get(
        upstreamUrl(req.url ?? '/', UPSTREAM_REGISTRY),
        req.headers.accept ?? 'application/json',
      );
      const address = server.address();
      const registry =
        address && typeof address !== 'string' ? `http://127.0.0.1:${address.port}` : '';
      const body =
        response.contentType.includes('json') && response.status === 200
          ? serializeForRegistry(
              mockPublishTimes(key, parseJsonValue(response.body.toString())),
              registry,
            )
          : response.body;
      res.writeHead(response.status, { 'content-type': response.contentType });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    proxyToUpstream(req, res);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(502);
    }
    res.end(`registry error: ${error instanceof Error ? error.message : String(error)}`);
  }
}
const server = createServer((req, res) => {
  void handleRequest(req, res).catch((error: unknown) => {
    res.destroy(error instanceof Error ? error : new Error(String(error)));
  });
});
// Node.js closes a connection that is idle for 6 seconds. If the event loop is
// blocked at that moment, it also closes a connection on which the next request
// already waits, and the client fails with "Connection reset by peer".
server.keepAliveTimeout = 0;

// Vite+ uses VP_PM_REGISTRY to download package managers. Each manager
// reads its own settings for dependencies. npm and Bun use NPM_CONFIG_REGISTRY.
// pnpm >= 10.6 reads PNPM_CONFIG_* (11.0 requires lowercase pnpm_config_*).
// Older pnpm reads npm_config_*. Yarn Berry only reads YARN_* and requires
// an explicit host allowlist for HTTP registries.
//
// Yarn Berry persists packuments (with our ephemeral-port tarball URLs) in
// its global folder, and bun's install cache trusts name@version without
// refetching, so a later run would reuse dead URLs or stale local package
// bytes. Give each run throwaway caches instead.
function buildRegistryEnv(registry: string) {
  // In a proxied environment (HTTP_PROXY/HTTPS_PROXY without a loopback
  // no-proxy entry), package managers would send the 127.0.0.1 registry
  // requests through the proxy and never reach this server; extend the
  // no-proxy list so loopback traffic always goes direct.
  const noProxy = [process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1']
    .filter(Boolean)
    .join(',');
  // Windows CI snapshot jobs put TEMP on a ReFS Dev Drive, where Bun's
  // cache/temp renames can fail with ENOTSUP. Keep its throwaway cache in
  // the user profile and its temporary files on the same filesystem.
  const bunCacheRoot =
    process.platform === 'win32' && process.env.CI !== undefined ? homedir() : tmpdir();
  const bunCacheDir = mkdtempSync(path.join(bunCacheRoot, 'vp-local-registry-bun-'));
  const bunTempDir = path.join(bunCacheDir, '.tmp');
  mkdirSync(bunTempDir);
  return {
    VP_PM_REGISTRY: registry,
    NPM_CONFIG_REGISTRY: registry,
    npm_config_registry: registry,
    PNPM_CONFIG_REGISTRY: registry,
    pnpm_config_registry: registry,
    YARN_NPM_REGISTRY_SERVER: registry,
    YARN_UNSAFE_HTTP_WHITELIST: '127.0.0.1',
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NPM_CONFIG_NOPROXY: noProxy,
    npm_config_noproxy: noProxy,
    YARN_GLOBAL_FOLDER: mkdtempSync(path.join(tmpdir(), 'vp-local-registry-yarn-')),
    BUN_INSTALL_CACHE_DIR: bunCacheDir,
    BUN_TMPDIR: bunTempDir,
    // bunx uses the platform temp directory, not BUN_TMPDIR. Its lockfiles
    // must not retain tarball URLs for a previous run's closed registry.
    TMPDIR: bunTempDir,
  };
}

function cleanupRegistryEnv(env: Record<string, string>): void {
  rmSync(env.YARN_GLOBAL_FOLDER, { recursive: true, force: true });
  rmSync(env.BUN_INSTALL_CACHE_DIR, { recursive: true, force: true });
  if (packedDir) {
    rmSync(packedDir, { recursive: true, force: true });
  }
}

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') {
    console.error('local-npm-registry: failed to bind');
    process.exit(1);
  }
  const registry = `http://127.0.0.1:${address.port}`;
  const registryEnv = buildRegistryEnv(registry);

  if (serve) {
    // First line is machine-readable so callers (e.g. patch-project.ts) can
    // spawn `--serve` and read the URL and env; the rest is copy-paste for
    // humans.
    const lines = [
      JSON.stringify({ registry, env: registryEnv }),
      '',
      `# serving local packages${packagesDir ? ` from ${packagesDir}` : ''}`,
      ...[...localPackuments.keys(), ...Object.keys(manifest)].map((name) => `#   ${name}`),
      '# run commands against it with:',
      ...Object.entries(registryEnv).map(([key, value]) => `export ${key}=${value}`),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
    const shutdown = () => {
      cleanupRegistryEnv(registryEnv);
      // Exit without waiting for `server.close()`: idle keep-alive
      // connections from package managers would delay the callback
      // indefinitely, leaking the process.
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const [cmd, ...cmdArgs] = command;
  const childEnv = snapshotRunner
    ? {
        ...process.env,
        [packagesDir ? 'VP_SNAP_PACKED_REGISTRY_ENV' : 'VP_SNAP_SHARED_REGISTRY_ENV']:
          JSON.stringify(registryEnv),
      }
    : { ...process.env, ...registryEnv };
  const child = spawn(cmd, cmdArgs, {
    env: childEnv,
    stdio: 'inherit',
  });
  const finish = (exitCode: number) => {
    cleanupRegistryEnv(registryEnv);
    server.closeAllConnections();
    server.close(() => process.exit(exitCode));
  };
  child.on('error', (error) => {
    console.error(`local-npm-registry: ${error.message}`);
    finish(1);
  });
  child.on('exit', (code, signal) => {
    finish(exitCodeFromClose(code, signal));
  });
});
