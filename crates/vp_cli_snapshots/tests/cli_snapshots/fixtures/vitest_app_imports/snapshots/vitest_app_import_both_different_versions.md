# vitest_app_import_both_different_versions

The page also fails when the versions of the project and Vite+ differ. `vp test` uses the copy of Vite+ for both.

## `node prepare.mjs 5.1.0`


## `vp install --ignore-scripts`


## `node check-copies.mjs`

```
The project and Vite+ have separate copies of different Vitest versions
```

## `vp dev`

```

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
Page error: Vitest failed to access its internal state.
```

## `vp build`


## `vp preview`

```
VITE+ - The Unified Toolchain for the Web

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
Page error: Vitest failed to access its internal state.
```

## `vp test run`

```
VITE+ - The Unified Toolchain for the Web

 RUN  <version> <workspace>/both

 ✓ src/main.test.js (1 test) <duration>
   ✓ vitest and vite-plus/test are the same instance <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```
