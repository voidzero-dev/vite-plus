# vpx_script_module_hooks

Module hooks of the program and module mocks of node:test give the same results as in plain Node.js. Node.js 24.11.0 runs the hooks of the loader off-thread, and the other releases run them in-thread.

## `vpx --no-warnings ./register.ts`

A script calls module.register(), on Node.js 22.23.4

```
from the hook
```

## `VP_NODE_VERSION=24.11.0 vpx --no-warnings ./register.ts`

```
from the hook
```

## `VP_NODE_VERSION=24.22.1 vpx --no-warnings ./register.ts`

```
from the hook
```

## `VP_NODE_VERSION=26.12.1 vpx --no-warnings ./register.ts`

```
from the hook
```

## `vpx --no-warnings --experimental-test-module-mocks ./mock.ts`

mock.module() for a TypeScript file and a built-in module

```
from the mock
mock-host
from the file
```

## `VP_NODE_VERSION=24.11.0 vpx --no-warnings --experimental-test-module-mocks ./mock.ts`

```
from the mock
mock-host
from the file
```

## `VP_NODE_VERSION=24.22.1 vpx --no-warnings --experimental-test-module-mocks ./mock.ts`

```
from the mock
mock-host
from the file
```

## `VP_NODE_VERSION=26.12.1 vpx --no-warnings --experimental-test-module-mocks ./mock.ts`

```
from the mock
mock-host
from the file
```

## `vpx --no-warnings --experimental-loader ./hooks.mjs ./errors.ts`

An error of Node.js and an error of the --experimental-loader keep their code and message

```
missing.ts: ERR_MODULE_NOT_FOUND: Cannot find module
blocked.ts: ERR_BLOCKED: blocked by the hook
```

## `VP_NODE_VERSION=24.11.0 vpx --no-warnings --experimental-loader ./hooks.mjs ./errors.ts`

```
missing.ts: ERR_MODULE_NOT_FOUND: Cannot find module
blocked.ts: ERR_BLOCKED: blocked by the hook
```

## `VP_NODE_VERSION=24.22.1 vpx --no-warnings --experimental-loader ./hooks.mjs ./errors.ts`

```
missing.ts: ERR_MODULE_NOT_FOUND: Cannot find module
blocked.ts: ERR_BLOCKED: blocked by the hook
```

## `VP_NODE_VERSION=26.12.1 vpx --no-warnings --experimental-loader ./hooks.mjs ./errors.ts`

```
missing.ts: ERR_MODULE_NOT_FOUND: Cannot find module
blocked.ts: ERR_BLOCKED: blocked by the hook
```

## `NODE_OPTIONS=--require ./older-hook.cjs vpx ./import-message.ts`

A hook that is older than the hooks of the loader gets the file that the loader found

```
the older hook gets message.ts
from the file
```

## `NODE_OPTIONS=--require ./older-hook.cjs VP_NODE_VERSION=26.12.1 vpx ./import-message.ts`

```
the older hook gets message.ts
from the file
```
