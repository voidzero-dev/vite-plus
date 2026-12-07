# pack_reads_declared_options

## `vpt cp pack.mjs vite.config.mjs`


## `vp pack --logLevel silent`

Use the declared pack plugin without running Vite config hooks.

```
ℹ Build start
```

## `vpt print-file dist/index.mjs`

```
// app/index.js
const app = "packed";
export { app };
```

## `vp pack --logLevel silent --out-dir dist-vite --from-vite`

Explicitly reuse the Vite transform alongside the pack plugin.

```
Creating the Vite transform
ℹ Using Vite config: <workspace>/vite.config.mjs
ℹ Build start
```

## `vpt print-file dist-vite/index.mjs`

```
// app/index.js
const app = "packed";
const fromVite = true;
export { app, fromVite };
```
