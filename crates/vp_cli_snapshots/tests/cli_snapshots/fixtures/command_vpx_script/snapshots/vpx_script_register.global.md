# vpx_script_register

Hooks that a script gives to module.register() run before the hooks of the loader, as on Node.js 24.11.0, where the loader itself uses module.register().

## `vpt mkdir -p node_modules/client`


## `vpt write-file node_modules/client/package.json '{ "name": "client", "type": "module", "exports": "./index.js" }
'`


## `vpt write-file node_modules/client/index.js 'console.log('\''the real client runs'\'');
export const message = '\''from the real client'\'';
'`


## `vpx --no-warnings ./redirect.ts`

A resolve hook in TypeScript gets the name of the package, so the package never runs, on Node.js 22.23.4

```
from the file
```

## `VP_NODE_VERSION=24.11.0 vpx --no-warnings ./redirect.ts`

```
from the file
```

## `VP_NODE_VERSION=24.22.1 vpx --no-warnings ./redirect.ts`

```
from the file
```

## `VP_NODE_VERSION=26.12.1 vpx --no-warnings ./redirect.ts`

```
from the file
```

## `vpx --no-warnings ../commonjs/register.mts`

A load hook gets the format commonjs for a file that compiles to CommonJS

```
format of ./format.ts for a hook -> commonjs
```

## `VP_NODE_VERSION=24.11.0 vpx --no-warnings ../commonjs/register.mts`

```
format of ./format.ts for a hook -> commonjs
```

## `VP_NODE_VERSION=24.22.1 vpx --no-warnings ../commonjs/register.mts`

```
format of ./format.ts for a hook -> commonjs
```

## `VP_NODE_VERSION=26.12.1 vpx --no-warnings ../commonjs/register.mts`

```
format of ./format.ts for a hook -> commonjs
```

## `VP_NODE_VERSION=24.22.1 vpx --no-warnings --require ./setup.ts ./register.ts`

Node.js runs a preload again on the thread of the hooks, where its import of ./setup-dependency.js also finds the .ts file

```
from the hook
```

## `VP_NODE_VERSION=26.12.1 vpx --no-warnings --require ./setup.ts ./register.ts`

```
from the hook
```

## `NODE_OPTIONS=--no-warnings vpx ./register-commonjs.ts`

On the thread of the hooks, require() compiles TypeScript too, also when the local vpx runs the script without a second process

```
commonjs: from the file
imported: from the file
```

## `NODE_OPTIONS=--no-warnings VP_NODE_VERSION=24.11.0 vpx ./register-commonjs.ts`

```
commonjs: from the file
imported: from the file
```

## `NODE_OPTIONS=--no-warnings VP_NODE_VERSION=24.22.1 vpx ./register-commonjs.ts`

```
commonjs: from the file
imported: from the file
```

## `NODE_OPTIONS=--no-warnings VP_NODE_VERSION=26.12.1 vpx ./register-commonjs.ts`

```
commonjs: from the file
imported: from the file
```
