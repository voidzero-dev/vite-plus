# esm_config_error_runs_once

An ES module config logs each run, and then throws.

## `vpt write-file vite.config.ts 'import fs from '\''node:fs'\'';

process.env.VP_TEST_CONFIG_RUNS = (process.env.VP_TEST_CONFIG_RUNS || '\'''\'') + '\''x'\'';
fs.appendFileSync('\''config-runs.log'\'', `${process.env.VP_TEST_CONFIG_RUNS}\n`);

throw new Error('\''VITE_API_URL is not set'\'');
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
! Warnings:
  - Could not load lint configuration in an isolated process. Skipped Vite/Vitest import rewrites; fix the config and re-run `vp migrate`.
```

## `vpt print-file config-runs.log`

the check does not run a failed config again in the same process, so each line is `x`

```
x
x
```
