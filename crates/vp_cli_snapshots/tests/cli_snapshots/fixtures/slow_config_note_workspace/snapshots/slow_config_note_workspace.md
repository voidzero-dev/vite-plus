# slow_config_note_workspace

## `cd packages/app && vp check index.js`

The root config has no fmt or lint block, so both tools use the config of the package. vp check loads it once for them and prints one note.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
note: Loading `vite.config.ts` took <duration>. See https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins
```

## `git init`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit --allow-empty -m init`


## `git add packages/app/index.js`


## `cd packages/app && vp staged`

vp staged changes to the root directory for its config. The path in the note starts from the package.

```
✔ node --version
note: Loading `../../vite.config.ts` took <duration>. See https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins
```

## `vp staged -qr --no-stash`

No note in quiet mode, also with grouped flags.

```
```

## `vp staged -rq --no-stash`

```
```
