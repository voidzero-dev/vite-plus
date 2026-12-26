# vitest_app_import_missing

Only `vp test` uses the Vitest that Vite+ bundles. An application that imports `vitest` without installing it fails in development and in the build.

## `vp dev`

```

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
Failed to resolve import "vitest" from "src/main.js". Does the file exist?
```

## `vp build`

**Exit code:** 1

```
✓ 4 modules transformed.
computing gzip size...
dist/index.html  <size> kB │ gzip: <size> kB
dist/main.js     <size> kB │ gzip: <size> kB

✗ Build failed in <duration>
error during build:
  Build failed with 1 error:

  Error: [vite+]: Rolldown failed to resolve import "vitest" from "<workspace>/single/src/main.js".
  This is most likely unintended because it can break your application at runtime.
  If you do want to externalize this module explicitly add it to
  `build.rolldownOptions.external`
    errors: [Getter/Setter]
  }
```

## `vp test run`

```

 RUN  <version> <workspace>/single

 ✓ src/main.test.js (1 test) <duration>
   ✓ uses the Vitest of Vite+ <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```
