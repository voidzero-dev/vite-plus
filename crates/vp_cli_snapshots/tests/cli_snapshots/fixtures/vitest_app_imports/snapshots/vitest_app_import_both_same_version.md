# vitest_app_import_both_same_version

An application that imports both `vitest` and `vite-plus/test` loads two copies of Vitest in the browser, and the page fails. `vp test` uses one copy for both.

## `node prepare.mjs`


## `vp install --ignore-scripts`


## `node check-copies.mjs`

```
The project and Vite+ have separate copies of the same Vitest version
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
