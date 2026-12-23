# migration_from_oxfmt_commonjs

A migrated script still formats when it is compiled to CommonJS, where the import becomes `require('vite-plus/fmt')`.

## `vpt write-file format.cts 'import { format } from '\''oxfmt'\'';

format('\''source.js'\'', '\''let  a=1'\'').then((result) => console.log(result.code));
'`


## `vp migrate --no-interactive`


## `vpt print-file format.cts`

```
import { format } from 'vite-plus/fmt';

format('source.js', 'let  a=1').then((result) => console.log(result.code));
```

## `vp pack format.cts --format cjs --deps.never-bundle vite-plus/fmt`


## `vpt grep-file dist/format.cjs 'require("vite-plus/fmt")'`

```
dist/format.cjs: found "require(\"vite-plus/fmt\")"
```

## `node dist/format.cjs`

```
let a = 1;
```
