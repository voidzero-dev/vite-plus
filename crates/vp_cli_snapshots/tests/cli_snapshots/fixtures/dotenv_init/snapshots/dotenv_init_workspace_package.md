# dotenv_init_workspace_package

vp dotenv init in a workspace package with a schema: the fmt setting belongs in the root config, so init prints it instead of editing a config.

## `vp install --ignore-scripts`


## `cd workspace/apps/web && vp dotenv init --no-interactive`

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.
It looks like you already have a .env.schema file 🎉
This init helper is meant to help you get a new project set up.
If you need to make changes to your schema or values, you can update your files directly.
See more docs at https://varlock.dev/guides/schema
Added env.d.ts to the `include` of tsconfig.json, so TypeScript applies the ENV types.
warn: Add 'apps/web/env.d.ts' to `fmt.ignorePatterns` in ../../vite.config.ts, so that `vp check` does not report the format of the file that varlock generates.
Run `vp dotenv check` to validate the values.
```

## `vpt print-file apps/web/tsconfig.json`

```
{
  "include": ["src", "env.d.ts"]
}
```

## `vpt print-file vite.config.ts`

unchanged

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: { singleQuote: true },
});
```

## `vpt print-file apps/web/vite.config.ts`

unchanged

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
});
```

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  fmt: { singleQuote: true, ignorePatterns: ['\''apps/web/env.d.ts'\''] },
});
'`


## `vp fmt --check`

the root settings apply to the package, and the generated types file is ignored

```
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 6 files using <n> threads.
```

## `cd workspace/apps/web && vp dotenv init --no-interactive`

the setup is done

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.
It looks like you already have a .env.schema file 🎉
This init helper is meant to help you get a new project set up.
If you need to make changes to your schema or values, you can update your files directly.
See more docs at https://varlock.dev/guides/schema
Run `vp dotenv check` to validate the values.
```
