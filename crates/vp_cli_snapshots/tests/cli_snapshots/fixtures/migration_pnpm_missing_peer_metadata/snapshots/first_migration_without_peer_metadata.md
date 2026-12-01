# first_migration_without_peer_metadata

A first migration of a clean workspace reconciles the member's temporary peer even when the initial install could not provide metadata.

## `vpt rm unit.test.ts`


## `vpt write-file package.json '{"name":"fresh-workspace","private":true,"packageManager":"pnpm@10.33.0"}
'`


## `vpt write-file pnpm-workspace.yaml 'packages: ['\''packages/*'\'']
'`


## `vpt write-file packages/lib/package.json '{"name":"lib","private":true,"devDependencies":{"vitest":"5.1.1","library":"file:../../library"}}
'`


## `vpt write-file packages/lib/unit.test.ts 'import { test } from '\''vitest'\'';
test('\''example'\'', () => {});
'`


## `vpt write-file .pnpmfile.cjs 'if ('\!'require('\''./package.json'\'').devDependencies?.['\''vite-plus'\'']) throw new Error('\''initial install unavailable'\'');
'`


## `vpt stat-file node_modules --assert missing`

```
node_modules: missing
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt print-file packages/lib/unit.test.ts`

```
import { test } from "vite-plus/test";
test("example", () => {});
```

## `pnpm install --frozen-lockfile --ignore-scripts`


## `vpt print-file packages/lib/package.json`

```
{
  "name": "lib",
  "private": true,
  "devDependencies": {
    "library": "file:../../library",
    "vite-plus": "catalog:"
  }
}
```
