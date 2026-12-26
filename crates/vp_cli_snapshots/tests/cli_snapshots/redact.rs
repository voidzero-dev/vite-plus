//! Normalization of captured terminal screens before they enter a snapshot.
//!
//! Redaction stays deliberately minimal: grid rendering already removes ANSI
//! noise, spinner frames, and
//! stdout/stderr interleaving, so every rule here should correspond to a real
//! source of nondeterminism (paths, durations, versions, machine parallelism).

use std::{borrow::Cow, sync::LazyLock};

// Compiled once per run: redaction runs on every snapshotted step, and regex
// compilation dominates matching cost at that frequency.
static UUID_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap()
});
// `vp create --transition` prints the git tree of the files before the run in
// its undo command. The tree id changes with every file in the case.
static GIT_RESTORE_SOURCE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(--source=)[0-9a-f]{40}(?:[0-9a-f]{24})?\b").unwrap());
// After a generator moves HEAD, it prints the commit to reset to. The commit
// id changes with the commit time of the case.
static GIT_RESET_SOFT_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(git reset --soft )[0-9a-f]{40}(?:[0-9a-f]{24})?\b").unwrap()
});
// One optional space covers units printed apart from the number, as in
// Vite's dev banner (`ready in 123 ms`).
static DURATION_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\b\d+(\.\d+)? ?(ns|µs|ms|s)\b").unwrap());
// Yarn prints elapsed times as one or several units (999ms vs 1s 0ms).
// Match the entire elapsed field, not adjacent values in timing tables.
static YARN_ELAPSED_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(\b(?:(?:Done|Failed)(?: with (?:warnings|errors))?|[Cc]ompleted) in )\d+(?:\.\d+)?(?:ms|s|m|h)\b(?:[ \t]+\d+(?:\.\d+)?(?:ms|s|m|h)\b)*",
    )
    .unwrap()
});
// Yarn omits the step timer entirely for fast steps. Keep the completion
// marker while removing its optional, already normalized elapsed field.
static YARN_STEP_TIMING_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(➤ YN0000: └ Completed) in <duration>").unwrap());
// Vitest v5 prints the timing breakdown as percentages. Its order and omitted
// zero-cost phases vary between runs, so redact the complete timing detail.
static VITEST_TIMING_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?m)(Duration\s+<duration>) \((?:[a-z]+ \d+%(?:, )?)+\)").unwrap()
});
// Vitest conditionally prints this advisory based on measured transform time.
// Remove the complete known block, not arbitrary Transform lines or failures.
static VITEST_TRANSFORM_CACHE_HINT_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(concat!(
        r"(?m)\n[ \t]*Transform [^\n]*transforming modules took <duration> · \d+% of tracked time, re-done on every run\n",
        r"[ \t]*persist transforms across runs with fsModuleCache: true\n",
        r"(?:[ \t]*on CI this only helps when the cache directory is persisted between runs\n)?",
        r"[ \t]*learn more: https://vitest\.dev/guide/improving-performance#caching-between-reruns(?:\n|$)",
    ))
    .unwrap()
});
// Rolldown prints this advisory when JavaScript callbacks take most of the
// measured build time, as the declaration plugin's compiler startup can on a
// loaded runner. Match only the first and last lines of the block, so a change
// to its table or notes needs no new rule. A line that starts with `[` stops
// the match, which keeps other Rolldown diagnostics.
static ROLLDOWN_BUNDLER_TIMINGS_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(concat!(
        r"(?m)^\[PLUGIN_TIMINGS\] [^\n]*\n",
        r"(?:(?:[^\[\n][^\n]*)?\n)*?",
        r"Learn more at https://rolldown\.rs/reference/InputOptions\.checks#bundlertimings(?:\n\n?|\z)",
    ))
    .unwrap()
});
// Only v-prefixed versions are masked: tool and runtime banners all print
// that form (`vite v7.3.2`, `vp v0.2.2`, `Node.js v24.18.0`) and churn on
// every dep bump, while bare semver literals (`app-1.0.0.tgz`,
// `"vitest": "4.0.13"`) are user-controlled values that snapshots must be
// able to assert.
static VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"\bv\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\b").unwrap()
});
// Vitest's delegated help prints a bare `vitest/5.0.1` banner. Match the
// complete line so paths, dependency pins, and other fixture values stay intact.
static VITEST_HELP_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?m)^vitest/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$")
        .unwrap()
});
static TOOLCHAIN_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\b").unwrap()
});
static TOOLCHAIN_REVISION_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\b[0-9a-f]{40}\b").unwrap());
static THREAD_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\d+ threads").unwrap());
// `vp pack`'s clean step reports how many stale files it removed from dist,
// which varies by platform (Windows leaves an extra artifact behind); the
// count carries no signal for cache-behavior baselines, so mask it like
// thread counts.
static CLEANING_COUNT_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"Cleaning \d+ files").unwrap());
const TS7_WARNING: &str = "warn: The `tsgo` generator on TypeScript 7.0 is deprecated and will be removed in the next minor. Upgrade to TypeScript 7.1 or later.";
// Task-cache replay merges stdout and stderr. Only the known compiler warning
// can move within pack's startup messages; other diagnostics delimit the block.
static PACK_STARTUP_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(&format!(
        r"(?m)(?:^(?:ℹ (?:entry: [^\n]*|tsconfig: [^\n]*|Build start|Emit types with typescript@[^\n]*)|{})(?:\n|$))+",
        regex::escape(TS7_WARNING)
    ))
    .unwrap()
});
// tsup's JS and declaration workers report progress concurrently. Recognize
// only progress lines, after duration/size redaction, and keep diagnostics out.
static TSUP_PROGRESS_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?m)(?:^(?:CJS|ESM|DTS) (?:Build start|⚡️ Build success in <duration>|[^\n]+ <size> (?:B|kB|KB|KiB|MB|MiB|GB|GiB))(?:\n|$))+",
    )
    .unwrap()
});
// Oxlint's summary line prints its active rule count ("with 95 rules"), which
// grows with every bundled oxlint upgrade; mask it like thread counts so lint
// baselines survive routine dep bumps.
static RULE_COUNT_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"with \d+ rules").unwrap());
// Some tool banners print runtime versions bare ("Node 24.18.0  pnpm 10.34.4"
// in vp create); mask those by tool-name context so user semver elsewhere
// stays assertable.
static TOOL_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"\b((?i:node(?:\.js)?|npm|pnpm|yarn|bun|deno|vp))([ /]+)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b",
    )
    .unwrap()
});
// bun banners append the build's short commit hash after the version
// ("bun pm trust v1.4.0 (34cbb9a40)"), which changes with every bun release.
// The version is already masked to `<version>` by the passes above; require
// the leading `bun <subcommand>` context so version-plus-hash lines from
// other tools stay assertable.
static BUN_BUILD_HASH_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(\bbun(?: [a-z-]+)* <version> )\([0-9a-f]{6,12}\)").unwrap()
});
// Environment diagnostics report executable paths using the platform's
// distribution layout. Normalize Windows `.exe`/`.cmd` locations to the Unix
// spelling used by the shared snapshots.
static WINDOWS_MANAGED_NODE_BIN_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(<home>/.vite-plus/js_runtime/node/(?:<version>|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?))/(node|npm|npx)\.(?:exe|cmd)\b",
    )
    .unwrap()
});
// Bash PATH output uses the runtime root on Windows and its bin directory on Unix.
static WINDOWS_MANAGED_NODE_PATH_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r#"(export PATH="<home>/.vite-plus/js_runtime/node/(?:<version>|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?))(:\$PATH")"#,
    )
    .unwrap()
});
static WINDOWS_MANAGED_PM_BIN_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"(<home>/.vite-plus/package_manager/[^"\r\n]+/bin/[A-Za-z0-9._-]+)\.cmd\b"#)
        .unwrap()
});
// The namespace separates the version from the tool name, so the general
// tool-name version mask does not reach it.
static PM_INSTALL_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(/package_manager/[^/]+/\.(?:verified|cache)-v1/)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?([/:])",
    )
    .unwrap()
});
// After masking the version, keep the key prefix visible and redact only the
// fingerprint, which can depend on the test registry's ephemeral port.
static PM_INSTALL_KEY_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(/package_manager/[^/]+/\.(?:verified-v1/<version>/|cache-v1/<version>/[rp]-))[0-9a-f]{32}([/:])",
    )
    .unwrap()
});
static COMMAND_NOT_FOUND_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(Command execution failed: )(?:No such file or directory \(os error 2\)|program not found)",
    )
    .unwrap()
});
// The workspace's own vite-plus / @voidzero-dev/vite-plus-core version is
// written verbatim into scaffolded catalogs and manifests (`vite-plus: 0.2.3`,
// `"vite-plus": "0.2.3"`, `npm:@voidzero-dev/vite-plus-core@0.2.3`). Unlike
// third-party deps it bumps on every Vite+ release, so mask it by package
// context while leaving other dep versions (core-js, typescript, ...)
// assertable. The `vite-plus` key form requires a line-leading key so package
// NAME values like `"vite-plus-application"` are untouched, and it needs a
// digit after the separator so `vite-plus: catalog:` stays verbatim. The `-- `
// form is a row of the `npm ls` tree.
static VP_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r#"(?m)(^\s*"?vite-plus"?\s*:\s*"?|-- vite-plus@|@voidzero-dev/vite-plus-core@)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?"#,
    )
    .unwrap()
});
// Standalone installation progress prints the release version in
// `info: installing vite-plus@0.3.3...`. The value changes for every release,
// so mask only this status-line context and keep other `vite-plus@<version>`
// output available for assertions.
static VP_INSTALL_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(installing vite-plus@)\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?",
    )
    .unwrap()
});
// `vp pack` names the declaration compiler with its package version
// (`ℹ Emit types with tsrs@7.1.0`, `ℹ Emit types with typescript@7.1.2`). The
// bundled tsrs and the TypeScript that migration installs bump with dependency
// upgrades, so mask the version in this line only. The compiler name stays,
// and a case that needs the exact compiler version prints it in its own step.
static DTS_EMIT_VERSION_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(Emit types with \S+@)\d[\w.+-]*").unwrap());
// `vp create`/`vp migrate` pin the exact resolved runtime and package-manager
// version into a scaffolded manifest's `devEngines` block (`{ "name": "yarn",
// "version": "4.17.0", ... }`, likewise pnpm/bun/node). Those track whatever
// the package manager or Node published most recently, so they churn on every
// upstream release exactly like the banner's `yarn <version>` line (already
// masked). Mask by the adjacent `"name"` context so a scaffolded pin is
// redacted while user-controlled semver in the same manifest (`"core-js":
// "3.39.0"`, a pre-existing `"packageManager": "bun@1.3.11"` input) stays
// assertable. The tool-name allowlist keeps ordinary top-level `"name":
// "my-app"` / `"version": "0.0.0"` pairs verbatim.
static DEV_ENGINES_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r#"("name":\s*"(?:node|npm|pnpm|yarn|bun|deno)",\s*"version":\s*")\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?"#,
    )
    .unwrap()
});
// `vp migrate` prints the CLI's own version bare in its completion banner
// (`◇ Migrated . to Vite+ 0.2.4`). Like the workspace's own vite-plus version
// above it bumps on every Vite+ release, so mask it by the `Vite+ ` context.
// The mixed-case, `+ `-then-digit anchor leaves the all-caps `VITE+ - The
// Unified Toolchain` header untouched.
static VP_BANNER_VERSION_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(Vite\+ )\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?").unwrap());
// The upgrade checker includes the running CLI's bare version in its diagnostic
// (`found vite-plus@<remote> (current: 0.2.4)`) and action lines (`Update
// available: 0.2.4 → <remote>` and `vp update available: 0.2.4 → <remote>`).
// The remote version belongs to the fixture and stays assertable; only the
// current version changes on every Vite+ release.
static VP_CURRENT_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(found vite-plus@[^\n]+ \(current: |(?:Update|vp update) available: )\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?",
    )
    .unwrap()
});
// `vp migrate`'s dependency version-change table prints `<name> <from> →
// <to>` rows (`vite-plus  0.1.21 → 0.2.4`, `vite  8.0.0 → 8.1.3`, `vitest
// 3.2.4 → 4.1.10`). The target of every managed-toolchain row (vite-plus,
// vite, vitest, `@vitest/*`) is the CLI's own or a bundled version that bumps
// on release, so mask it (VP_VERSION_RE's `key:` form does not reach the
// space-aligned table). The source (what the project has installed) is
// fixture-controlled and stays verbatim, so the "raw upstream vite" row keeps
// its `8.0.0`. Any middle column (source / `latest` / empty when adding) is
// consumed non-greedily up to the arrow.
static VP_UPGRADE_TARGET_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?m)^(\s*(?:vite-plus|vite|vitest|@vitest/[a-z0-9-]+)\s+[^\n→]*?(?:→|->)\s*)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?",
    )
    .unwrap()
});
// The vitest ecosystem (`vitest`, `@vitest/*`) is a Vite+-managed toolchain
// version too: `vp migrate` pins the bundled version into catalogs / overrides
// (`vitest: 4.1.10` in a pnpm catalog, `"@vitest/coverage-v8": "4.1.10"` in a
// resolutions block), which bumps whenever the bundle refreshes. Mask it by
// key context like the vite-plus version, matching the YAML (`key: ver`) and
// JSON (`"key": "ver"`) spellings, including wildcard override keys such as
// `'@vitest/browser@*'`. The `\d` anchor keeps `vitest: catalog:` verbatim.
static MANAGED_TEST_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r#"(?m)^(\s*['"]?(?:vitest|@vitest/[a-z0-9-]+)(?:@\*)?['"]?\s*:\s*['"]?)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?"#,
    )
    .unwrap()
});
// Environment-management output prints the resolving runtime as a labelled
// `Node:` field, an installed-package table column, or the current `lts`
// target. Default inspection also prints the current target in its fallback
// and alias-resolution messages. The npm shim records the node it ran under
// into a BinConfig's `"nodeVersion"` value. All track the environment's managed
// default (not a fixture pin), so they churn with runtime upgrades; mask by
// context so fixture-pinned versions elsewhere stay assertable.
static WHICH_NODE_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r#"(?m)(Node:\s+|"nodeVersion":\s*"|Default Node\.js version set to [^()\n]+ \(currently |No default Node\.js version configured\. Using latest LTS \(|Currently resolves to:\s+|^\S+@\S+\s{2,})\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?"#,
    )
    .unwrap()
});
// Output bytes differ across OSes (line endings, embedded paths), so byte
// sizes and content-derived asset hashes can never be part of a shared
// snapshot. The unit is kept ("<size> kB"): it only changes when content
// crosses a magnitude boundary, which is real signal. Durations stay fully
// masked instead, because their unit flips with timing (999ms vs 1.00s).
static SIZE_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"\b\d+(?:\.\d+)?(\s?)(B|kB|KB|KiB|MB|MiB|GB|GiB)\b").unwrap()
});
static ASSET_HASH_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"-([A-Za-z0-9_-]{8})\.(js|mjs|cjs|css)\b").unwrap());
// The per-case local-registry proxy binds an ephemeral port that package
// managers echo back in error messages (`GET http://127.0.0.1:57984/...`).
// The `http://` anchor keeps static help-text hosts (`127.0.0.1:9229`)
// verbatim.
static LOCAL_REGISTRY_URL_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"http://127\.0\.0\.1:\d+").unwrap());
static VITEST_API_PORT_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"((?:API|Browser runner) started at http://(?:localhost|127\.0\.0\.1):)\d+")
        .unwrap()
});
// npm names its debug log after the wall-clock start of the failing run.
static NPM_LOG_NAME_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"\d{4}-\d{2}-\d{2}T\d{2}_\d{2}_\d{2}_\d{3}Z(-debug-\d+\.log)").unwrap()
});
// npm prints the cutoff of `min-release-age`, which is relative to the current time.
static NPM_BEFORE_DATE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"( with a date before )[^\n]+?(\.\s)").unwrap());
// pnpm prints the cutoff of `minimumReleaseAge`.
static PNPM_CUTOFF_DATE_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(within the minimumReleaseAge cutoff \()[^)\n]+").unwrap()
});
// `vite-plus` pins `yuku`, so an upgrade changes its version.
static YUKU_VERSION_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\b(yuku@=?)\d+\.\d+\.\d+").unwrap());
// A live spinner's captured frame is whichever glyph was on screen when the
// step ended; normalize all Braille frames to one glyph.
static SPINNER_FRAME_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        "[\u{280B}\u{2819}\u{2839}\u{2838}\u{283C}\u{2834}\u{2826}\u{2827}\u{2807}\u{280F}]",
    )
    .unwrap()
});
// pnpm's install progress lines (`Progress: resolved 1, ...`, `Packages: +1`)
// appear and interleave nondeterministically under a PTY; strip them. A failed
// install that `vp create` reports indents the progress line.
static PNPM_PROGRESS_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?m)^(?:[ \t]*Progress: resolved .*|Packages: \+\d+|\++)\n?").unwrap()
});
// Successful registry requests can emit a warning solely because of network
// latency. Keep request errors and other warnings in the snapshot.
static PNPM_SLOW_REQUEST_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?m)^[ \t\u{2009}]*WARN[ \t\u{2009}]+Request took <duration>: https?://\S+[ \t]*(?:\n|$)",
    )
    .unwrap()
});
// pnpm conditionally explains whether packages were cloned or hard-linked and
// prints platform-specific store paths. The block depends on store state and
// filesystem capabilities rather than fixture behavior, so strip it.
static PNPM_STORE_INFO_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?m)^Packages are (?:cloned|copied|hard linked) from the content-addressable store to the virtual store\.\n  Content-addressable store is at: .*\n  Virtual store is at:\s+.*\n?",
    )
    .unwrap()
});
// Bun emits this warning based on filesystem timing, sometimes after a
// same-line lifecycle or resolution progress indicator. Neither is part of the result.
static BUN_SLOW_FILESYSTEM_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?m)^[ \t]*(?:[⚙🔍]\u{FE0F}?[ \t]+\S+[ \t]+\[\d+/\d+\][ \t]+)?warn: Slow filesystem detected\. If [^\n]+ is a network drive, consider setting \$BUN_INSTALL_CACHE_DIR to a local folder\.(?:\n|$)",
    )
    .unwrap()
});
// pnpm reads a removed package's manifest concurrently with unlinking the
// package, so its removal summary may omit the version. Strip that version
// within dependency sections of pnpm output; keep names and added versions.
// `pnpm dedupe` omits the Done footer, so also recognize its removal count.
static PNPM_REMOVAL_COUNT_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?m)^Packages: -\d+\n").unwrap());
static PNPM_DEPENDENCY_SECTION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?m)^(?:dependencies|devDependencies|optionalDependencies):\n(?:[^\n]+\n?)*",
    )
    .unwrap()
});
static PNPM_REMOVED_VERSION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?m)^(- \S+) \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$")
        .unwrap()
});
// Stack frames under file:// URLs carry line:column offsets of the bundled
// chunk that produced them, which shift with every build of the bundle (and
// the chunk hash in the frame path shifts with content); the error message
// above the trace is the assertion, so drop the frames.
static STACK_FRAME_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?m)^\s+at .*file://.*\n?").unwrap());
// Vite's build banner ("vite v8.1.5 building client environment for
// production...") races the Rust vite-reporter's same-line progress
// rewrites: the banner goes through Node's buffered stdout while the
// reporter writes erase sequences straight to the fd, so on a slow machine
// the erase lands on the banner's line and the final grid drops it (CI),
// while a fast machine keeps it (local). Drop the line everywhere; the
// reporter's transformed/size lines still assert the build ran.
static VITE_BUILD_BANNER_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?m)^vite (?:v\d[^ ]*|<version>) building .* environment for .*\n?")
        .unwrap()
});
// The npm 404 line echoes the upstream registry's message tail, which differs
// between registries (npmjs vs a mirror behind the local-registry proxy).
static NPM_404_TAIL_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?m)(404 Not Found - GET \S+ - ).*$").unwrap());
// yarn1 prefixes its summary with a sparkles emoji only when the console
// supports it (absent on the Windows runner); strip it.
static YARN_SPARKLE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new("\u{2728}\\s+").unwrap());
// The global-install spinner row shows how many packages had finished when
// the terminal painted (`Installing global packages (1/2)`), a race against
// the error output that follows.
static INSTALL_PROGRESS_COUNT_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(Installing global packages \()\d+/(\d+\))").unwrap());
// pnpm's self-update banner (a box-drawing block around "Update available!
// X -> Y") appears whenever the fixture's pinned pnpm is older than the
// latest release its cache knows, so its content churns with pnpm releases
// and its position races other output. The closure guard keeps every other
// box (oxlint code frames, vp's own message boxes) verbatim.
static BOX_BLOCK_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?m)(?:^[ \t]*\n)*^[ \t]*\u{256D}.*\n(?:^[ \t]*\u{2502}.*\n)+^[ \t]*\u{2570}.*\n(?:^[ \t]*\n)*").unwrap()
});
// yarn1 prefixes its `[1/4] Resolving packages...` step lines with an emoji
// on macOS only (its emoji default is darwin-gated), so a baseline recorded
// on one platform breaks the others; strip the emoji and its padding.
static YARN1_STEP_EMOJI_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?m)^(\[\d/\d\]) [\x{1F300}-\x{1FAFF}]\x{FE0F}?\s+").unwrap()
});
// yarn berry prints a two-line YN0065 telemetry notice (plus a blank line)
// only on the first run against a given global folder, so its presence
// depends on what ran earlier in the environment; strip it entirely.
static YARN_TELEMETRY_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?m)^\u{27A4} YN0065: [^\n]*\n(?:[ \t]*\n)*").unwrap());
// Yarn's file archive hashes and lockfile checksums differ across platforms.
static YARN_FILE_HASH_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(::hash=)[0-9a-f]+(&locator=)").unwrap());
static YARN_LOCKFILE_CHECKSUM_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?m)^(\x{27A4} YN0028: [^\n]*checksum: )[0-9a-f]+/[0-9a-f]+").unwrap()
});
// `vp staged` reports the backup stash it created; the short hash covers a
// commit of the working tree at run time, so it can never be stable.
static STASH_HASH_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"((?:git stash|Done backing up original state) \()[0-9a-f]+(\))").unwrap()
});
// Package managers emit blank separator lines whose count races their own
// progress rendering under a PTY; collapse runs so spacing is stable.
static BLANK_RUN_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\n{3,}").unwrap());
// pnpm prints its dependency-section headers and summary line with a blank
// count that races its own progress repainting; pin exactly one blank line
// before each so parallel-load timing cannot shift the layout.
static PNPM_SECTION_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"\n+((?:dependencies|devDependencies|optionalDependencies):\n)").unwrap()
});
static PNPM_DONE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\n+(Done in <duration>)").unwrap());
// pnpm's per-project change-summary rows (`.        |   +1 +`) race the
// progress rows painted around them; pin them flush against the preceding
// line. Stacked rows are untouched (a single newline does not match).
static PNPM_SUMMARY_ROW_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\n{2,}([^\n|]*\|\s+[+-]\d+[ +-]*\n)").unwrap());
static NODE_WARNING_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?m)^\(node:\d+\) ExperimentalWarning:.*\n?").unwrap());
static NODE_TRACE_WARNING_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?m)^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n?",
    )
    .unwrap()
});
// A version-probe step (`npm --version` / `npx --version`) prints a lone bare
// semver in its fenced code block (no `v` prefix, so the generic VERSION_RE
// misses it). The value tracks the managed Node's bundled npm or a
// packageManager pin, both of which vary by environment, so
// mask it. Applied via `redact_version_probe_output` ONLY to steps the runner
// identifies as version probes: other steps' bare versions in a block (a
// printed `.node-version` file) are fixture-controlled assertions that must
// stay verbatim. e.g. "```\n10.9.4\n```" -> "```\n<version>\n```".
static BARE_VERSION_BLOCK_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(```\n)\d+\.\d+\.\d+(?:-[0-9A-Za-z.+-]+)?(\n```)").unwrap()
});
// npm prints an "update available" notice on a throttled, per-environment
// schedule, so whether it appears at all is non-deterministic. Strip the notice
// lines so `npm run` output is stable regardless of the check's timing.
static NPM_NOTICE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?m)^npm notice.*\n?").unwrap());
// Vitest prints the run's wall-clock start time ("Start at  HH:MM:SS"), which
// is nondeterministic; mask it (the adjacent Duration line is already masked to
// <duration>).
static START_AT_TIME_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(Start at\s+)\d{1,2}:\d{2}:\d{2}").unwrap());
// `vp env which` prints an `Installed:` field for a global package holding the
// wall-clock date the install ran, so it drifts with the calendar rather than
// with any fixture input. Mask by the label context (like the sibling `Node:`
// field above) so deterministic package-metadata dates elsewhere (a registry's
// published-at timestamps in `vp view`) stay verbatim.
static INSTALLED_DATE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(Installed:\s+)\d{4}-\d{2}-\d{2}").unwrap());
// The toolchain manifest records the package build time for compiled tools
// whose Cargo version is only a placeholder. Builds produce a fresh timestamp,
// so mask it while preserving both the human `built` label and JSON field.
static TOOLCHAIN_BUILD_TIME_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r#"((?:vite-task \(built |"builtAt":\s*"))\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z"#,
    )
    .unwrap()
});

#[expect(
    clippy::disallowed_types,
    reason = "String mutation required by regex replace and cow_replace APIs"
)]
fn redact_string(s: &mut String, redactions: &[(&str, &str)], normalize_separators: bool) {
    use cow_utils::CowUtils as _;
    for (from, to) in redactions {
        if let Cow::Owned(replaced) = s.as_str().cow_replace(from, to) {
            *s = replaced;
        }
    }
    // Normalize path separators unconditionally on Windows: tools print
    // OS-native separators for relative paths too (`src\index.ts`), which no
    // absolute-path redaction pair ever matches. Debug-formatted paths escape
    // separators (`\\`); collapse those BEFORE converting so they cannot
    // become `//` (collapsing afterwards would also mangle `https://` URLs).
    // Skipped for formatted-snapshot captures, whose literal escape
    // renderings (`\x1b[...`) must survive byte for byte.
    if cfg!(windows) && normalize_separators {
        while s.contains("\\\\") {
            if let Cow::Owned(replaced) = s.as_str().cow_replace("\\\\", "\\") {
                *s = replaced;
            }
        }
        // Selective: only a backslash BETWEEN path-like characters is a
        // separator (`src\index.ts`). A blanket replacement would also
        // rewrite backslashes in ASCII art (a cowsay speech bubble) that
        // must stay identical across platforms. Looped because matches
        // cannot overlap (`a\b\c` needs two passes).
        static SEP_RE: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new(r"([a-zA-Z0-9._>-])\\([a-zA-Z0-9._@-])").unwrap());
        while SEP_RE.is_match(s) {
            *s = SEP_RE.replace_all(s, "$1/$2").into_owned();
        }
    }
}

/// Expands one `(path, label)` pair into the variants child processes may
/// print: raw, without the Windows `\\?\` verbatim prefix, and Debug-format
/// escaped (backslashes doubled). Longest variants sort first so partial
/// replacements never leave stray prefixes behind.
#[expect(
    clippy::disallowed_types,
    reason = "String required to own generated path variants for replacement"
)]
fn path_variants(path: &str, label: &'static str) -> Vec<(String, &'static str)> {
    use cow_utils::CowUtils as _;
    // Every spelling a child process may print: raw, verbatim-prefix
    // stripped, debug-escaped (`\\`), and forward-slash (file:// URLs, JS
    // stack frames; the separator-normalization pass runs after redaction,
    // so those need their own variants). Longest-first ordering makes the
    // more specific spellings win.
    let stripped = path.strip_prefix(r"\\?\").unwrap_or(path);
    // macOS tmpdirs live behind a /var -> /private/var symlink; tools that
    // canonicalize (pnpm link, yarn portals) print the resolved form, so
    // redact that spelling too.
    let canonical = dunce::canonicalize(path)
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
        .filter(|c| c != path && c != stripped);
    let mut variants: Vec<String> = [Some(path), Some(stripped), canonical.as_deref()]
        .into_iter()
        .flatten()
        .flat_map(|p| {
            let forward = p.cow_replace('\\', "/").into_owned();
            // A file URL keeps the slash before a drive letter (`file:///D:/ws`) and
            // percent-encodes its path, so also redact that spelling: the URL becomes
            // `file://<label>` on every platform. Set as a string, so Windows-style paths
            // work on Unix too; the setter encodes `#` and `?`, and `%` is encoded first,
            // as `pathToFileURL` does.
            let url_path = url::Url::parse("file:///").ok().map(|mut url| {
                url.set_path(&forward.cow_replace('%', "%25"));
                url.path().to_owned()
            });
            [p.to_owned(), p.cow_replace('\\', r"\\").into_owned(), forward]
                .into_iter()
                .chain(url_path)
        })
        .collect();
    variants.sort_by_key(|v| std::cmp::Reverse(v.len()));
    variants.dedup();
    variants.into_iter().map(|v| (v, label)).collect()
}

/// Redacts a captured screen. `paths` maps machine-specific absolute paths to
/// stable labels, e.g. `(<staged fixture root>, "<workspace>")`,
/// `(<case home>, "<home>")`, `(<repo checkout>, "<repo>")`.
#[expect(
    clippy::disallowed_types,
    reason = "String required by regex replace_all and cow_replace APIs"
)]
pub fn redact_output(
    mut output: String,
    paths: &[(&str, &'static str)],
    normalize_separators: bool,
) -> String {
    // Keep installation guidance snapshots portable while matching the full platform command.
    output = output.replace(
        "powershell -c \"irm https://vite.plus/ps1 | iex\"",
        "curl -fsSL https://vite.plus | bash",
    );
    // Piped Windows commands retain CRLF, unlike the rendered PTY output.
    {
        use cow_utils::CowUtils as _;
        if let Cow::Owned(replaced) = output.as_str().cow_replace("\r\n", "\n") {
            output = replaced;
        }
    }
    // ConPTY repaints rows padded to the full grid width with explicit
    // spaces when a second console client attaches to the terminal. Trailing
    // blanks are never meaningful in a rendered grid, so trim every row on
    // every platform, keeping one snapshot valid across OSes (Unix captures
    // already come trimmed from vt100, so this is a no-op there).
    if output.lines().any(|line| line.ends_with([' ', '\t'])) {
        let had_trailing_newline = output.ends_with('\n');
        output = output.lines().map(str::trim_end).collect::<Vec<_>>().join("\n");
        if had_trailing_newline {
            output.push('\n');
        }
    }

    let mut redactions: Vec<(String, &'static str)> = Vec::new();
    for (path, label) in paths {
        redactions.extend(path_variants(path, label));
    }
    let borrowed: Vec<(&str, &str)> =
        redactions.iter().map(|(from, to)| (from.as_str(), *to)).collect();
    redact_string(&mut output, &borrowed, normalize_separators);

    // Normalize platform-specific managed executable paths and missing-command
    // diagnostics before applying the general version redactions below.
    output = WINDOWS_MANAGED_NODE_BIN_RE.replace_all(&output, "${1}/bin/${2}").into_owned();
    output = WINDOWS_MANAGED_NODE_PATH_RE.replace_all(&output, "${1}/bin${2}").into_owned();
    output = WINDOWS_MANAGED_PM_BIN_RE.replace_all(&output, "${1}").into_owned();
    output = PM_INSTALL_VERSION_RE.replace_all(&output, "${1}<version>${2}").into_owned();
    output = PM_INSTALL_KEY_RE.replace_all(&output, "${1}<key>${2}").into_owned();
    output = COMMAND_NOT_FOUND_RE.replace_all(&output, "${1}program not found").into_owned();

    // Redact UUIDs to "<uuid>"
    output = UUID_RE.replace_all(&output, "<uuid>").into_owned();

    // Redact the git tree id in `git restore --source=<id>` to "<tree>".
    output = GIT_RESTORE_SOURCE_RE.replace_all(&output, "${1}<tree>").into_owned();
    output = GIT_RESET_SOFT_RE.replace_all(&output, "${1}<commit>").into_owned();

    // Redact durations like "0ns", "123ms" or "1.23s" to "<duration>".
    // Runs before version redaction so "1.23s" never half-matches as a version.
    output = YARN_ELAPSED_RE.replace_all(&output, "${1}<duration>").into_owned();
    output = DURATION_RE.replace_all(&output, "<duration>").into_owned();
    output = VITEST_TIMING_RE.replace_all(&output, "$1 (<timing>)").into_owned();
    output = VITEST_TRANSFORM_CACHE_HINT_RE.replace_all(&output, "").into_owned();
    output = ROLLDOWN_BUNDLER_TIMINGS_RE.replace_all(&output, "").into_owned();

    // Redact semver-shaped versions (bundled tool versions, Node versions).
    output = VERSION_RE.replace_all(&output, "<version>").into_owned();
    output = VITEST_HELP_VERSION_RE.replace_all(&output, "vitest/<version>").into_owned();

    // Toolchain output is generated from the bundled manifest, so every
    // version and compiled revision changes when that manifest is refreshed.
    // Detect the command's human, hint, and JSON forms before masking bare
    // semver values, which remain assertable in other snapshot output.
    if output.contains("Vite+ toolchain (")
        || output.contains("through its toolchain.")
        || output.contains("\"vitePlusVersion\"")
    {
        output = TOOLCHAIN_VERSION_RE.replace_all(&output, "<version>").into_owned();
        output = TOOLCHAIN_REVISION_RE.replace_all(&output, "<revision>").into_owned();
    }

    // Redact bare runtime-tool versions by name context (see TOOL_VERSION_RE)
    output = TOOL_VERSION_RE.replace_all(&output, "$1$2<version>").into_owned();

    // Redact bun's build hash next to an already-masked version
    // (see BUN_BUILD_HASH_RE), which changes with every bun release.
    output = BUN_BUILD_HASH_RE.replace_all(&output, "$1(<hash>)").into_owned();

    // Redact the workspace's own vite-plus/core version by package context
    // (see VP_VERSION_RE), which bumps on every release.
    output = VP_VERSION_RE.replace_all(&output, "${1}<version>").into_owned();

    // Redact the release version in standalone installation progress output.
    output = VP_INSTALL_VERSION_RE.replace_all(&output, "${1}<version>").into_owned();

    // Redact the declaration compiler version that `vp pack` prints
    // (see DTS_EMIT_VERSION_RE), which bumps with tsrs and TypeScript upgrades.
    output = DTS_EMIT_VERSION_RE.replace_all(&output, "${1}<version>").into_owned();

    // Redact scaffolded devEngines runtime/package-manager pins by name
    // context (see DEV_ENGINES_VERSION_RE), which track upstream releases.
    output = DEV_ENGINES_VERSION_RE.replace_all(&output, "${1}<version>").into_owned();

    // Redact the CLI's own version in the `vp migrate` completion banner
    // (see VP_BANNER_VERSION_RE), which bumps on every release.
    output = VP_BANNER_VERSION_RE.replace_all(&output, "${1}<version>").into_owned();

    // Redact the CLI's own current version in upgrade-check output while
    // preserving the fixture-controlled remote version.
    output = VP_CURRENT_VERSION_RE.replace_all(&output, "${1}<version>").into_owned();

    // Redact the managed-toolchain row targets of `vp migrate`'s version-change
    // table (see VP_UPGRADE_TARGET_RE); the CLI/bundled target bumps on release.
    output = VP_UPGRADE_TARGET_RE.replace_all(&output, "${1}<version>").into_owned();

    // Redact the bundled vitest-ecosystem versions `vp migrate` pins into
    // catalogs/overrides (see MANAGED_TEST_VERSION_RE), which bump on bundle
    // refresh like the vite-plus version.
    output = MANAGED_TEST_VERSION_RE.replace_all(&output, "${1}<version>").into_owned();

    // Redact the environment's managed default runtime version by label/key
    // context (see WHICH_NODE_VERSION_RE).
    output = WHICH_NODE_VERSION_RE.replace_all(&output, "${1}<version>").into_owned();

    // Redact thread counts like "16 threads" to "<n> threads"
    output = THREAD_RE.replace_all(&output, "<n> threads").into_owned();

    // Redact platform-dependent pack clean counts like "Cleaning 2 files"
    output = CLEANING_COUNT_RE.replace_all(&output, "Cleaning <n> files").into_owned();

    // Redact oxlint rule counts like "with 95 rules" to "with <n> rules"
    output = RULE_COUNT_RE.replace_all(&output, "with <n> rules").into_owned();

    // Redact byte-size numbers like "0.12 kB" to "<size> kB" (unit kept)
    output = SIZE_RE.replace_all(&output, "<size>${1}${2}").into_owned();

    // Redact content-hash suffixes in emitted asset names
    // (`index-Dra_-aT4.js` to `index-<hash>.js`). Requires a digit or an
    // uppercase letter in the hash so ordinary 8-letter words in filenames
    // (`some-tsconfig.js`) survive.
    output = ASSET_HASH_RE
        .replace_all(&output, |caps: &regex::Captures| {
            let hash = &caps[1];
            if hash.bytes().any(|b| b.is_ascii_digit() || b.is_ascii_uppercase()) {
                format!("-<hash>.{}", &caps[2])
            } else {
                caps[0].to_owned()
            }
        })
        .into_owned();

    // Remove Node.js experimental warnings (e.g., Type Stripping warnings)
    output = NODE_WARNING_RE.replace_all(&output, "").into_owned();
    output = NODE_TRACE_WARNING_RE.replace_all(&output, "").into_owned();

    // Strip npm's non-deterministic update notice (see NPM_NOTICE_RE). The
    // bare-version-block mask is NOT applied here: it is scoped to version-probe
    // steps via `redact_version_probe_output`.
    output = NPM_NOTICE_RE.replace_all(&output, "").into_owned();

    // Strip pnpm's self-update banner (guarded: only boxes that contain it).
    // Whether the banner appears at all races pnpm's notifier cache, so the
    // stripped text must equal the banner-absent text: the block plus its
    // surrounding blank runs collapses to a single paragraph break, and
    // trailing blank lines are trimmed below so an end-positioned banner
    // leaves no residue either.
    output = BOX_BLOCK_RE
        .replace_all(&output, |caps: &regex::Captures| {
            if caps[0].contains("Update available") { "\n".to_owned() } else { caps[0].to_owned() }
        })
        .into_owned();

    output = YARN_STEP_TIMING_RE.replace_all(&output, "${1}").into_owned();

    // Mask the racy completed-count in the global-install spinner row
    output = INSTALL_PROGRESS_COUNT_RE.replace_all(&output, "${1}<n>/${2}").into_owned();

    // Drop build-dependent stack frames, normalize the upstream-dependent npm
    // 404 tail, and strip yarn1's console-dependent sparkles prefix
    output = STACK_FRAME_RE.replace_all(&output, "").into_owned();
    output = VITE_BUILD_BANNER_RE.replace_all(&output, "").into_owned();
    output = NPM_404_TAIL_RE.replace_all(&output, "${1}<message>").into_owned();
    output = YARN_SPARKLE_RE.replace_all(&output, "").into_owned();

    // Strip yarn1's darwin-only step emoji, yarn berry's first-run telemetry
    // notice, and the stash hash `vp staged` reports for its backup
    output = YARN1_STEP_EMOJI_RE.replace_all(&output, "${1} ").into_owned();
    output = YARN_TELEMETRY_RE.replace_all(&output, "").into_owned();
    output = YARN_FILE_HASH_RE.replace_all(&output, "${1}<hash>${2}").into_owned();
    output = YARN_LOCKFILE_CHECKSUM_RE.replace_all(&output, "${1}<hash>").into_owned();
    output = STASH_HASH_RE.replace_all(&output, "${1}<hash>${2}").into_owned();

    // Mask the local-registry proxy's ephemeral port, npm's timestamped debug
    // log name, live spinner frames, and timing-dependent pnpm/Bun diagnostics
    output = LOCAL_REGISTRY_URL_RE.replace_all(&output, "http://127.0.0.1:<port>").into_owned();
    output = VITEST_API_PORT_RE.replace_all(&output, "${1}<port>").into_owned();
    output = NPM_LOG_NAME_RE.replace_all(&output, "<timestamp>${1}").into_owned();
    output = NPM_BEFORE_DATE_RE.replace_all(&output, "${1}<date>${2}").into_owned();
    output = PNPM_CUTOFF_DATE_RE.replace_all(&output, "${1}<date>").into_owned();
    output = YUKU_VERSION_RE.replace_all(&output, "${1}<version>").into_owned();
    output = SPINNER_FRAME_RE.replace_all(&output, "\u{283F}").into_owned();
    output = PNPM_PROGRESS_RE.replace_all(&output, "").into_owned();
    output = PNPM_SLOW_REQUEST_RE.replace_all(&output, "").into_owned();
    output = PNPM_STORE_INFO_RE.replace_all(&output, "").into_owned();
    output = BUN_SLOW_FILESYSTEM_RE.replace_all(&output, "").into_owned();

    if output.contains("Done in <duration> using pnpm <version>")
        || PNPM_REMOVAL_COUNT_RE.is_match(&output)
    {
        output = PNPM_DEPENDENCY_SECTION_RE
            .replace_all(&output, |caps: &regex::Captures| {
                PNPM_REMOVED_VERSION_RE.replace_all(&caps[0], "${1}").into_owned()
            })
            .into_owned();
    }

    // Pin racy blank-line layout last, after every rule above that strips
    // whole lines (banner box, stack frames, progress rows) has run, so the
    // newlines those strips leave behind collapse the same way whether or not
    // the stripped text appeared.
    output = PNPM_SECTION_RE.replace_all(&output, "\n\n${1}").into_owned();
    output = PNPM_DONE_RE.replace_all(&output, "\n\n${1}").into_owned();
    output = PNPM_SUMMARY_ROW_RE.replace_all(&output, "\n${1}").into_owned();
    output = BLANK_RUN_RE.replace_all(&output, "\n\n").into_owned();
    while output.ends_with("\n\n") {
        output.pop();
    }

    // Mask vitest's nondeterministic wall-clock "Start at" time
    output = START_AT_TIME_RE.replace_all(&output, "${1}<time>").into_owned();

    // Mask the calendar-dependent install date in `vp env which` output
    output = INSTALLED_DATE_RE.replace_all(&output, "${1}<date>").into_owned();

    // Mask the generated toolchain build timestamp.
    output = TOOLCHAIN_BUILD_TIME_RE.replace_all(&output, "${1}<build-time>").into_owned();

    // Remove ^C echo that Unix terminal drivers emit when ETX (0x03) is written
    // to the PTY. Windows ConPTY does not echo it.
    {
        use cow_utils::CowUtils as _;
        if let Cow::Owned(replaced) = output.as_str().cow_replace("^C", "") {
            output = replaced;
        }
    }

    // Sort consecutive diagnostic blocks to handle non-deterministic tool output
    // (e.g., oxlint reports warnings in arbitrary order due to multi-threading).
    // Each block starts with "  ! " and ends at the next empty line. Most
    // screens have none, so skip the split/rejoin allocation entirely then.
    if output.contains("  ! ") {
        output = sort_diagnostic_blocks(&output);
    }

    if output.contains(TS7_WARNING) {
        output = PACK_STARTUP_RE
            .replace_all(&output, |caps: &regex::Captures| normalize_pack_startup(&caps[0]))
            .into_owned();
    }

    if output.contains("DTS Build start") {
        output = TSUP_PROGRESS_RE
            .replace_all(&output, |caps: &regex::Captures| normalize_tsup_progress(&caps[0]))
            .into_owned();
    }

    output
}

/// Masks the bare semver a version-probe step (`npm --version` /
/// `npx --version`) prints as the sole content of its fenced code block (see
/// BARE_VERSION_BLOCK_RE). The runner applies this on top of `redact_output`
/// only for steps it identifies as version probes, so fixture-controlled bare
/// versions elsewhere (a printed `.node-version` file) stay assertable.
#[expect(clippy::disallowed_types, reason = "String required by regex replace_all API")]
pub fn redact_version_probe_output(output: String) -> String {
    BARE_VERSION_BLOCK_RE.replace_all(&output, "${1}<version>${2}").into_owned()
}

#[expect(clippy::disallowed_types, reason = "String return required by regex replace_all API")]
fn normalize_pack_startup(block: &str) -> String {
    let lines: Vec<_> = block.split('\n').collect();
    let warnings = lines.iter().filter(|&&line| line == TS7_WARNING).count();
    let starts = lines.iter().filter(|&&line| line == "ℹ Build start").count();
    let entries = lines.iter().filter(|line| line.starts_with("ℹ entry: ")).count();
    if warnings == 0 || starts != 1 || entries != 1 {
        return block.to_owned();
    }

    let mut ordered = Vec::with_capacity(lines.len());
    for line in lines {
        if line == TS7_WARNING {
            continue;
        }
        ordered.push(line);
        if line == "ℹ Build start" {
            ordered.extend(std::iter::repeat_n(TS7_WARNING, warnings));
        }
    }
    ordered.join("\n")
}

#[expect(clippy::disallowed_types, reason = "String return required by regex replace_all API")]
fn normalize_tsup_progress(block: &str) -> String {
    const PHASES: [&str; 3] = ["CJS ", "ESM ", "DTS "];
    let mut lines: Vec<_> = block.split('\n').collect();
    for phase in PHASES {
        let progress: Vec<_> = lines.iter().filter_map(|line| line.strip_prefix(phase)).collect();
        if progress.is_empty() {
            continue;
        }
        let starts = progress.iter().filter(|&&line| line == "Build start").count();
        let successes =
            progress.iter().filter(|&&line| line == "⚡️ Build success in <duration>").count();
        if starts != 1 || successes != 1 {
            return block.to_owned();
        }
    }

    // Stable sorting preserves every line and each worker's order.
    // An empty final element preserves the original trailing newline.
    lines.sort_by_key(|line| {
        PHASES.iter().position(|phase| line.starts_with(phase)).unwrap_or(PHASES.len())
    });
    lines.join("\n")
}

#[expect(
    clippy::disallowed_types,
    reason = "String return required because join produces a String"
)]
fn sort_diagnostic_blocks(output: &str) -> String {
    let parts: Vec<&str> = output.split('\n').collect();
    let mut result: Vec<&str> = Vec::new();
    let mut i = 0;

    while i < parts.len() {
        if parts[i].starts_with("  ! ") {
            let mut blocks: Vec<Vec<&str>> = Vec::new();

            loop {
                if i >= parts.len() || !parts[i].starts_with("  ! ") {
                    break;
                }
                let mut block: Vec<&str> = Vec::new();
                while i < parts.len() && !parts[i].is_empty() {
                    block.push(parts[i]);
                    i += 1;
                }
                blocks.push(block);
                // Skip the empty line separator between blocks
                if i < parts.len() && parts[i].is_empty() {
                    i += 1;
                }
            }

            blocks.sort();

            // Append an empty-line separator after every block.
            for block in &blocks {
                result.extend_from_slice(block);
                result.push("");
            }
        } else {
            result.push(parts[i]);
            i += 1;
        }
    }

    result.join("\n")
}
