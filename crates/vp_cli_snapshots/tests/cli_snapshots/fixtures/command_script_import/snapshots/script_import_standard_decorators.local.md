# script_import_standard_decorators

Without experimentalDecorators, the public preload runs standard decorators and accessor fields. Node.js 22.18.0 uses the asynchronous hooks, and 24.22.1 uses the synchronous hooks.

## `node --import vite-plus/register ./main.ts`

An ES module

```
accessor name
method greet
class Example
hello from example true
```

## `node --import vite-plus/register ./main.cts`

CommonJS

```
accessor name
method greet
class Example
hello from example object
```

## `VP_NODE_VERSION=24.22.1 node --import vite-plus/register ./main.ts`

```
accessor name
method greet
class Example
hello from example true
```

## `VP_NODE_VERSION=24.22.1 node --import vite-plus/register ./main.cts`

```
accessor name
method greet
class Example
hello from example object
```
