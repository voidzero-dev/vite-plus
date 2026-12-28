# command_init_inline_config_global_cli_only

A project without vite-plus gets a config that does not import it, so lint and build still work.

## `vpt write-file node_modules/vite-plus/package.json '{ "name": "vite-plus", "exports": {} }'`

hides the vite-plus that the test runner links


## `vpt write-file index.html '<script type="module" src="/index.js"></script>'`


## `vpt write-file index.js 'console.log(1);
'`


## `vp run lint:init`

```
VITE+ - The Unified Toolchain for the Web

warn: This project does not use vite-plus. Learn how to migrate: https://viteplus.dev/guide/migrate
$ vp lint --init ⊘ cache disabled
VITE+ - The Unified Toolchain for the Web

Added 'lint' to 'vite.config.ts'.
```

## `vp fmt --init`

```
VITE+ - The Unified Toolchain for the Web

Added 'fmt' to 'vite.config.ts'.
```

## `vpt print-file vite.config.ts`

```
export default {
  fmt: {
    ignorePatterns: [],
  },
  lint: { options: { typeAware: true, typeCheck: true } },
};
```

## `vp lint index.js`

```
VITE+ - The Unified Toolchain for the Web

warn: This project does not use vite-plus. Learn how to migrate: https://viteplus.dev/guide/migrate
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp build --logLevel error`

```
VITE+ - The Unified Toolchain for the Web

warn: This project does not use vite-plus. Learn how to migrate: https://viteplus.dev/guide/migrate
```
