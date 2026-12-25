# vpx_script_commonjs_decorators

Standard decorators in CommonJS output require() runtime helpers that the project cannot resolve itself. Node.js 24.22.1 uses the in-thread hooks, and 24.11.0 uses the off-thread hooks.

## `cd commonjs && vpx ./decorators.ts`

ES module syntax compiled to CommonJS

```
decorating method run
decorating class Service
commonjs object tagged Service [running decorators.ts]
```

## `cd commonjs && VP_NODE_VERSION=24.11.0 vpx ./decorators.ts`

```
decorating method run
decorating class Service
commonjs object tagged Service [running decorators.ts]
```

## `cd cjs/standard && vpx ./deco.ts`

No import or export, in a package without "type"

```
decorating method run
commonjs object, count 1
```

## `cd cjs/standard && VP_NODE_VERSION=24.11.0 vpx ./deco.ts`

```
decorating method run
commonjs object, count 1
```
