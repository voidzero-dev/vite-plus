# check_in_package_isolates_root_environment

Each config loads the .env file next to it. Oxfmt and Oxlint do not get the variables of the root config.

## `vpt write-file package.json '{ "private": true, "type": "module", "workspaces": ["packages/*"] }'`


## `vpt write-file packages/app/package.json '{ "name": "app", "type": "module" }'`


## `vpt write-file packages/app/input.js 'console.log(1);
'`


## `vpt write-file .env 'REVIEW_NO_CONSOLE=off
'`


## `vpt write-file packages/app/.env 'REVIEW_NO_CONSOLE=error
'`


## `vpt write-file vite.config.mjs 'process.loadEnvFile(import.meta.dirname + '\''/.env'\''); export default Object.freeze({ staged: {} });'`


## `vpt write-file packages/app/vite.config.mjs 'import { loadEnv } from '\''vite-plus'\''; export default ({ mode }) => ({ fmt: Object.freeze({}), lint: { rules: { '\''no-console'\'': loadEnv(mode, import.meta.dirname, '\''REVIEW_'\'').REVIEW_NO_CONSOLE } } });'`


## `cd packages/app && vp check input.js`

The package sets no-console to error.

**Exit code:** 1

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
error: Lint issues found
× eslint(no-console): Unexpected console statement.
   ╭─[input.js:1:1]
 1 │ console.log(1);
   · ───────────
   ╰────
  help: Delete this console statement.

Found 1 error and 0 warnings in 1 file (<duration>, <n> threads)
```

## `cd packages/app && vp lint input.js`

The same result.

**Exit code:** 1

```

  × eslint(no-console): Unexpected console statement.
   ╭─[input.js:1:1]
 1 │ console.log(1);
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
