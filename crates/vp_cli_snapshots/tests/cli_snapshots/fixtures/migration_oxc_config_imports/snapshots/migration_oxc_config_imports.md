# migration_oxc_config_imports

The Vite config of an existing Vite+ project imports `oxlint.config.ts` and `oxfmt.config.ts`. Both import `defineConfig` from the standalone tool, so an upgrade must keep that tool.

## `vp install --ignore-scripts`


## `vp lint src`

Before the upgrade, `vp lint` reads the rule from `oxlint.config.ts`.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

note: You are running `vp lint` as a Vite+ built-in command. If you meant to run the lint npm script, use `vpr lint` instead.

  × eslint(no-console): Unexpected console statement.
   ╭─[src/index.js:1:1]
 1 │ console.log('hello');
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file package.json oxlint.config.ts oxfmt.config.ts`

```
{
  "name": "migration-oxc-config-imports",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "vp build",
    "lint": "vp lint src"
  },
  "devDependencies": {
    "oxfmt": "latest",
    "oxlint": "latest",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@12.11.2"
}
import { defineConfig } from 'oxlint';

export default defineConfig({
  rules: {
    'no-console': 'error',
  },
});
import { defineConfig } from 'oxfmt';

export default defineConfig({
  singleQuote: true,
});
```

## `vpt rm -rf node_modules`


## `vp install --ignore-scripts`


## `vp lint src`

After the upgrade, the same rule applies.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

note: You are running `vp lint` as a Vite+ built-in command. If you meant to run the lint npm script, use `vpr lint` instead.

  × eslint(no-console): Unexpected console statement.
   ╭─[src/index.js:1:1]
 1 │ console.log('hello');
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp fmt --check src`

Oxfmt still uses single quotes.

```
VITE+ - The Unified Toolchain for the Web

Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```

## `vp build`


## `vpt stat-file dist/index.html --assert file`

```
dist/index.html: file
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

Another migration has nothing to change.

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
