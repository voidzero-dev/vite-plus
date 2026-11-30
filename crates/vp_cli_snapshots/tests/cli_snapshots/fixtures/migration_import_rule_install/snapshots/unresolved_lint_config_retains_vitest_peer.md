# unresolved_lint_config_retains_vitest_peer

A config that still throws after install keeps the upstream Vitest import and its Vite peer. Rerunning migration does not reinstall.

## `vpt json-edit package.json devDependencies.vitest 5.1.1`


## `vpt write-file vite.config.ts 'export default () => { throw new Error('\''missing project setting'\''); };
'`


## `vpt write-file .pnpmfile.cjs 'require('\''node:fs'\'').writeFileSync(require('\''node:path'\'').join(__dirname, '\''install-requested'\''), '\''install'\'');
module.exports = {};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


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
  "type": "module"
}
```

## `vpt print-file unit.test.ts`

```
import { test } from 'vitest';
test('application', () => {});
```

## `vpt stat-file node_modules/vite/package.json --assert file`

```
node_modules/vite/package.json: file
```

## `vpt stat-file install-requested --assert file`

```
install-requested: file
```

## `vpt rm install-requested`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt stat-file install-requested --assert missing`

```
install-requested: missing
```
