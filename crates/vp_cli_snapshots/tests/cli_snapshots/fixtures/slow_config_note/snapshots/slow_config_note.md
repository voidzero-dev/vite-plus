# slow_config_note

## `vp lint src`

Oxlint loads the config and prints the note after its output.

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
note: Loading `vite.config.ts` took <duration>. See https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins
```

## `vp fmt --check src`

The same with Oxfmt.

```
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
note: Loading `vite.config.ts` took <duration>. See https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins
```

## `vp check src`

Both tools reuse the config that vp check loads, so the note prints once.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
note: Loading `vite.config.ts` took <duration>. See https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins
```

## `vp pack`

The pack entry loads the config.

```
ℹ entry: src/index.js
ℹ Build start
ℹ dist/index.mjs  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
note: Loading `vite.config.ts` took <duration>. See https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins
```

## `vp run lint`

Only vp run prints the note, not the task.

```
$ vp lint src
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.

note: Loading `vite.config.ts` took <duration>. See https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins
```

## `vp lint --silent src`

No note with --silent.

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp fmt -- --list-different src`

The same after a leading --, which `pnpm run` keeps and the local CLI consumes.

```
```

## `vp pack --logLevel silent`

No note with the log level silent.

```
ℹ Build start
ℹ Cleaning <n> files
```

## `vpt pipe-stdin x -- node ../node_modules/vite-plus/bin/vp lint src`

No note if only stdin is piped, as in a pre-push hook.

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `CI=true vp lint src`

No note in CI.

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
