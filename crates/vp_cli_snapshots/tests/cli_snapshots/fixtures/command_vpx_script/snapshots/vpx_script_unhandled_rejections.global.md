# vpx_script_unhandled_rejections

An error that ends the start or the script is not an unhandled rejection, so --unhandled-rejections does not hide it.

## `vpx ./src/throws.ts`

Exit code 1, on Node.js 22.23.4

**Exit code:** 1

```

node:internal/modules/run_main:123
    triggerUncaughtException(
    ^
thrown by the script
(Use `node --trace-uncaught ...` to show where the exception was thrown)

Node.js <version>
```

## `VP_NODE_VERSION=24.22.1 vpx ./src/throws.ts`

**Exit code:** 1

```

node:internal/modules/run_main:107
    triggerUncaughtException(
    ^
thrown by the script
(Use `node --trace-uncaught ...` to show where the exception was thrown)

Node.js <version>
```

## `VP_NODE_VERSION=26.12.1 vpx ./src/throws.ts`

**Exit code:** 1

```

node:internal/modules/run_main:111
    triggerUncaughtException(
    ^
thrown by the script
(Use `node --trace-uncaught ...` to show where the exception was thrown)

Node.js <version>
```

## `vpx ./src/missing-binding.ts`

vpx cannot load its native binding

```
exit code 1 Cannot find native binding
```
