# vpx_script_glob_imports

import.meta.glob finds modules by pattern, as in Vite. Node.js 22.18.0 runs the ESM hooks off-thread, and the later releases run them in-thread.

## `vpx ./server.ts`

The keys are sorted and relative to the importer, and no route runs

```
[ './routes/health.ts', './routes/users.test.ts', './routes/users.ts' ]
```

## `vpx ./forms.ts`

Negative patterns, eager, import, base, exhaustive, and caseSensitive; eager modules run before the importer

```
auth.ts runs
forms.ts runs
lazy [
  './routes/admin/index.tsx',
  './routes/health.ts',
  './routes/users.ts'
]
lazy value ok
eager { './hooks/auth.ts': [Module: null prototype] { name: 'auth' } }
import { './hooks/auth.ts': 'auth' }
base [ './health.ts', './users.test.ts', './users.ts' ] ok
exhaustive [
  './routes/.hidden.ts',
  './routes/health.ts',
  './routes/users.test.ts',
  './routes/users.ts'
]
ignore case [ './routes/health.ts' ]
no match {}
```

## `VP_NODE_VERSION=22.23.4 vpx ./forms.ts`

In-thread hooks on Node.js 22

```
auth.ts runs
forms.ts runs
lazy [
  './routes/admin/index.tsx',
  './routes/health.ts',
  './routes/users.ts'
]
lazy value ok
eager { './hooks/auth.ts': [Module: null prototype] { name: 'auth' } }
import { './hooks/auth.ts': 'auth' }
base [ './health.ts', './users.test.ts', './users.ts' ] ok
exhaustive [
  './routes/.hidden.ts',
  './routes/health.ts',
  './routes/users.test.ts',
  './routes/users.ts'
]
ignore case [ './routes/health.ts' ]
no match {}
```

## `VP_NODE_VERSION=24.22.1 vpx ./forms.ts`

In-thread hooks on Node.js 24

```
auth.ts runs
forms.ts runs
lazy [
  './routes/admin/index.tsx',
  './routes/health.ts',
  './routes/users.ts'
]
lazy value ok
eager { './hooks/auth.ts': [Module: null prototype] { name: 'auth' } }
import { './hooks/auth.ts': 'auth' }
base [ './health.ts', './users.test.ts', './users.ts' ] ok
exhaustive [
  './routes/.hidden.ts',
  './routes/health.ts',
  './routes/users.test.ts',
  './routes/users.ts'
]
ignore case [ './routes/health.ts' ]
no match {}
```

## `VP_NODE_VERSION=26.12.1 vpx ./forms.ts`

In-thread hooks on Node.js 26

```
auth.ts runs
forms.ts runs
lazy [
  './routes/admin/index.tsx',
  './routes/health.ts',
  './routes/users.ts'
]
lazy value ok
eager { './hooks/auth.ts': [Module: null prototype] { name: 'auth' } }
import { './hooks/auth.ts': 'auth' }
base [ './health.ts', './users.test.ts', './users.ts' ] ok
exhaustive [
  './routes/.hidden.ts',
  './routes/health.ts',
  './routes/users.test.ts',
  './routes/users.ts'
]
ignore case [ './routes/health.ts' ]
no match {}
```

## `vpx ./exact.ts`

Each entry loads the file its key names, also with a TypeScript file of the same name next to it, and a negative pattern can name a folder

```
./pages/hello.js loads hello.js
./pages/hello.ts loads hello.ts
A written import of ./pages/hello.js loads hello.ts
```

## `VP_NODE_VERSION=26.12.1 vpx ./exact.ts`

In-thread hooks on Node.js 26

```
./pages/hello.js loads hello.js
./pages/hello.ts loads hello.ts
A written import of ./pages/hello.js loads hello.ts
```

## `vpx ./position.ts`

An error after a glob call on the same line keeps its source position

```
3 position.ts:3:59
```

## `vpx ./unsupported.ts`

A pattern that needs Vite's project root fails before the script runs

**Exit code:** 1

```

node:internal/modules/run_main:123
    triggerUncaughtException(
    ^
Error: Failed to transform file://<workspace>/glob/src/unsupported.ts:

  x Invalid glob: "/src/routes/*.ts". oxc-node has no project root, so the glob must start with './' or '../'
   ,-[<workspace>/glob/src/unsupported.ts:2:40]
 1 | console.log('never runs');
 2 | export const routes = import.meta.glob('/src/routes/*.ts');
   :                                        ^^^^^^^^^^^^^^^^^^
   `----
    at async nextLoad (node:internal/modules/esm/hooks:748:22)
    at async Hooks.load (node:internal/modules/esm/hooks:385:20)
    at async handleMessage (node:internal/modules/esm/worker:199:18) {
  code: 'GenericFailure'
}

Node.js <version>
```

## `cd glob/commonjs && vpx ./main.ts`

A file with a glob call is an ES module, also in a package without "type"

```
undefined { './plugins/cache.ts': 'cache' }
```

## `cd glob/commonjs && vpx ./require.cts`

require() loads it as an ES module too

```
undefined { './plugins/cache.ts': 'cache' }
```
