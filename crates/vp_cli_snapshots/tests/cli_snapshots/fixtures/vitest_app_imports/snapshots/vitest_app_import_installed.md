# vitest_app_import_installed

An application gets the Vitest that the project installed. `vp test` still runs the one that Vite+ bundles.

## `vpt write-file node_modules/vitest/package.json '{"name":"vitest","version":"4.0.0","type":"module","exports":"./index.js"}
'`


## `vpt write-file node_modules/vitest/index.js 'export const expect = '\''Vitest of the project'\'';
'`


## `vp dev`

```

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
import { expect } from "/node_modules/vitest/index.js";
```

## `vp build`

```
✓ 5 modules transformed.
computing gzip size...
dist/index.html  <size> kB │ gzip: <size> kB
dist/main.js     <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/main.js 'Vitest of the project'`

```
dist/main.js: found "Vitest of the project"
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
