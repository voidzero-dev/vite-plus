# vpx_script_commonjs_imports_esm

A file that compiles to CommonJS loads an ES module that has imports of its own, from the project and from an npm package. Node.js 22.23.4 and 24.11.0 give the compiled source a require() that cannot do this.

## `vpt mkdir -p node_modules/esm-only/lib`


## `vpt write-file node_modules/esm-only/package.json '{ "name": "esm-only", "type": "module", "exports": "./index.js" }
'`


## `vpt write-file node_modules/esm-only/index.js 'import { name } from '\''./lib/name.js'\'';

export { name };
export default `default of ${name}`;
'`


## `vpt write-file node_modules/esm-only/lib/name.js 'export const name = '\''esm-only'\'';
'`


## `vpx ./esm-main.ts`

The entry point and a helper, on Node.js 22.23.4

```
./esm/index.mjs -> esm/index.mjs, esm/dep.mjs
esm-only -> esm-only, default of esm-only
main module -> true
```

## `VP_NODE_VERSION=24.11.0 vpx ./esm-main.ts`

With the off-thread hooks

```
./esm/index.mjs -> esm/index.mjs, esm/dep.mjs
esm-only -> esm-only, default of esm-only
main module -> true
```

## `VP_NODE_VERSION=24.22.1 vpx ./esm-main.ts`

```
./esm/index.mjs -> esm/index.mjs, esm/dep.mjs
esm-only -> esm-only, default of esm-only
main module -> true
```

## `vpx ./esm-named.mts`

An ES module gets the named exports of the helper, and errors keep their line

```
named export of ./esm-helper.ts -> esm-only, default of esm-only
position in a stack trace -> esm-helper.ts:6
```

## `VP_NODE_VERSION=24.11.0 vpx ./esm-named.mts`

```
named export of ./esm-helper.ts -> esm-only, default of esm-only
position in a stack trace -> esm-helper.ts:6
```

## `VP_NODE_VERSION=26.12.1 vpx ./esm-named.mts`

```
named export of ./esm-helper.ts -> esm-only, default of esm-only
position in a stack trace -> esm-helper.ts:6
```
