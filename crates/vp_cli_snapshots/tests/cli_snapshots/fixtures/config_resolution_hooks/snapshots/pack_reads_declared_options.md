# pack_reads_declared_options

## `vpt cp pack.mjs vite.config.mjs`


## `vp pack --logLevel silent`

Apply both eager and lazy pack transforms without the top-level Vite transform.

```
Creating the pack transform
ℹ Build start
```

## `vpt print-file dist/index.mjs`

```
// app/index.js
const app = "packed";
const fromLazyPack = true;
export { app, fromLazyPack };
```

## `vp pack --logLevel silent --out-dir dist-vite --from-vite`

Apply the top-level Vite transform alongside both pack transforms.

```
Creating the pack transform
ℹ Using Vite config: <workspace>/vite.config.mjs
Creating the Vite transform
ℹ Build start
```

## `vpt print-file dist-vite/index.mjs`

```
// app/index.js
const app = "packed";
const fromVite = true;
const fromLazyPack = true;
export { app, fromLazyPack, fromVite };
```
