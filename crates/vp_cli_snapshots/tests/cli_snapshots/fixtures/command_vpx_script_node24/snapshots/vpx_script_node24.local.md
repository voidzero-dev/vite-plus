# vpx_script_node24

From Node.js 24.11.1 (and 22.22.3) the loader uses in-thread module.registerHooks() instead of a module.register() hooks thread.

## `vpx ./main.ts`

```
registerHooks commonjs .cts true
```

## `vpx ./import-cjs.ts`

An imported CommonJS module can require() other files

```
nested commonjs .cts
```

## `vpx ./import-both.ts`

A .cts with ES module syntax fails with the same error on the in-thread path

```
Failed to transform <workspace>/both.cts: a `.cts` file is CommonJS, but this one uses ES module syntax (`import`, `export` or `import.meta`), which oxc-node does not compile to CommonJS. Rename it to `.mts` to run it as an ES module, or write it as CommonJS with `import x = require("...")` and `export =`.
```

## `cd cjs && vpx ./deco.ts`

CommonJS output require()s runtime helpers that the project cannot resolve itself

```
decorated run
commonjs object, count 1
```

## `cd commonjs && vpx ./quoted-field.ts`

ES module syntax compiled to CommonJS: a decorated field with a quoted name fails here too

**Exit code:** 1

```
<repo>/packages/cli/dist/script-preload.cjs:1082
        if (typeof source === "string" && source.includes(`${OXC_NODE_HELPERS}decorateElement`) && LOST_FIELD_NAME.test(source)) throw new Error(lostFieldNameMessage(file));
                                                                                                                                       ^

Error: Failed to transform file://<workspace>/commonjs/quoted-field.ts: vpx does not support a standard decorator on an instance field with a quoted name, such as `@column 'first-name'`. Write the name in brackets: `@column ['first-name']`.
    at rejectLostFieldName (<repo>/packages/cli/dist/script-preload.cjs:1082:129)
    at load (<repo>/packages/cli/dist/script-preload.cjs:1234:2)
    at nextStep (node:internal/modules/customization_hooks:189:26)
    at loadWithHooks (node:internal/modules/customization_hooks:374:18)
    at #loadSync (node:internal/modules/esm/loader:829:16)
    at ModuleLoader.load (node:internal/modules/esm/loader:787:26)
    at ModuleLoader.loadAndTranslate (node:internal/modules/esm/loader:498:31)
    at #getOrCreateModuleJobAfterResolve (node:internal/modules/esm/loader:564:36)
    at afterResolve (node:internal/modules/esm/loader:611:52)
    at ModuleLoader.getOrCreateModuleJob (node:internal/modules/esm/loader:617:12)

Node.js <version>
```
