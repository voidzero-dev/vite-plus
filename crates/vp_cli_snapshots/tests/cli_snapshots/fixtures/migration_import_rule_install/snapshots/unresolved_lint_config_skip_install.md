# unresolved_lint_config_skip_install

Skipping dependency installation still supplies the retained Vitest peer for a later pnpm install.

## `vpt json-edit package.json devDependencies.vitest 5.1.1`


## `vpt write-file vite.config.ts 'export default () => { throw new Error('\''missing project setting'\''); };
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt stat-file node_modules --assert missing`

```
node_modules: missing
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "lint-policy": "file:./lint-policy",
    "vite": "catalog:",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  },
  "name": "migration-import-rule-install",
  "packageManager": "pnpm@12.11.2",
  "private": true,
  "scripts": {
    "build": "vp build"
  },
  "type": "module",
  "_vpProvisionalVitePeer": "catalog:"
}
```

## `pnpm install --no-frozen-lockfile --ignore-scripts`


## `node check-vite-peer.mjs`

```
The project and Vite+ share Vitest and Vite+ core
```
