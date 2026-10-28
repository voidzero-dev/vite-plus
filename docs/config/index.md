# Configuring Vite+

Vite+ keeps project configuration in one place: `vite.config.ts`, allowing you to consolidate many top-level configuration files in a single file. You can keep using your Vite configuration such as `server` or `build`, and add Vite+ blocks for the rest of your workflow:

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  server: {},
  build: {},
  preview: {},

  create: {},
  run: {},
  fmt: {},
  lint: {},
  check: {},
  test: {},
  pack: {},
  staged: {},
  dotenv: {},
});
```

## Vite+ Specific Configuration

Vite+ extends the basic Vite configuration with these additions:

- [`create`](/config/create) for project and template scaffolding defaults
- [`run`](/config/run) for Vite Task
- [`fmt`](/config/fmt) for Oxfmt
- [`lint`](/config/lint) for Oxlint
- [`check`](/config/check) for `vp check` defaults
- [`test`](/config/test) for Vitest
- [`pack`](/config/pack) for tsdown
- [`staged`](/config/staged) for staged-file checks
- [`dotenv`](/config/dotenv) for `.env` schema loading and secret redaction
- [`defaultPackage`](#defaultpackage) for the default target of bare app commands at a workspace root

## defaultPackage

Default target directory for `vp dev` / `vp build` / `vp preview` / `vp pack` when you invoke them bare in the directory containing the config, an implicit [`vp -C <dir>`](/guide/monorepo#app-commands):

```ts [vite.config.ts]
export default {
  defaultPackage: './frontend',
};
```

vp reads the values without executing the config, so `defaultPackage` also works at repository roots with no vite-plus dependency (for example a Laravel or Rails repo whose Vite app lives in `frontend/`, with vite-plus installed only there). That static read is why the values must stay plain string literals rather than expressions. An explicit `-C` or positional target always wins over the config.

## Read config from a tool

Use `loadUserConfig` from `vite-plus/config` to read the values a project exports. For example, a tool can request only the formatter and linter settings.

```ts
import { loadUserConfig } from 'vite-plus/config';

const loaded = await loadUserConfig({ fields: ['fmt', 'lint'] });
if (loaded) {
  console.log(loaded.path, loaded.config.fmt, loaded.config.lint);
}
```

By default, the loader looks only in the current directory. Set `cwd` to change that directory. Set `configFile` to select a file by absolute path or relative to `cwd`. The loader returns `undefined` if it finds no file during discovery. It throws if an explicit file is missing or cannot load.

For selected fields, the loader first tries to read literals without running JavaScript. If that fails, it calls Vite's `loadConfigFromFile`. Set `skipStaticExtraction: true` to skip the literal read when your tool has already tried its own. Omit `fields` to evaluate the whole config. Evaluation runs imports, top-level code, and config functions, including async functions. It skips Vite plugin hooks and leaves paths as declared. Use `configEnv` to pass a different command or mode to a config function. The defaults are `build` and `development`.

Use `loaded.dependencies` to watch for config changes. It contains the absolute path of the config file and the local files Vite bundled with it, without duplicates. A static read returns only the config file. Refresh the watch list after each load because the set of imports can change.
