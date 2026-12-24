# create_tanstack_plain_pnpm_workspace

The root config must load when only the TanStack app depends on vite-plus.

## `cd cli && vp pm pack --out ../tarballs/cli-1.0.0.tgz`


## `vpt mkdir ../standalone`


## `vpt cp -r react-start ../react-start`


## `cd ../standalone && VP_PACKAGE_MANAGER=pnpm@11.24.0 vp create @tanstack/start --no-interactive --no-agent --no-editor --no-hooks -- app`


## `vpt stat-file ../standalone/app/src/routeTree.gen.ts --assert file`

```
../standalone/app/src/routeTree.gen.ts: file
```

## `vp create @tanstack/start --no-interactive --no-agent --no-editor --no-hooks -- web`


## `vpt stat-file apps/web/src/routeTree.gen.ts --assert file`

```
apps/web/src/routeTree.gen.ts: file
```

## `vpt stat-file node_modules/vite-plus/package.json --assert missing`

```
node_modules/vite-plus/package.json: missing
```

## `vpt stat-file apps/web/node_modules/vite-plus/package.json --assert file`

```
apps/web/node_modules/vite-plus/package.json: file
```

## `vpt print-file vite.config.ts`

```
export default {
  lint: { ignorePatterns: ["apps/web/src/routeTree.gen.ts"] },
  fmt: { ignorePatterns: ["apps/web/src/routeTree.gen.ts"] },
};
```

## `vpt write-file ../node_modules/vite-plus/package.json '{"exports":{}}'`


## `cd apps/web && vp check --continue-on-error src/other.ts`

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `pnpm add --workspace-root --save-dev --save-exact vite@8.1.3 typescript@7.0.2`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite'\'';

export default defineConfig({ build: { sourcemap: true } });
'`


## `vp exec tsc -p .`


## `vp create @tanstack/start --no-interactive --no-agent --no-editor --no-hooks -- admin`


## `vpt print-file vite.config.ts`

Creating another app preserves the upstream Vite config.

```
import { defineConfig } from 'vite';

export default defineConfig({ build: { sourcemap: true } });
```

## `vp exec tsc -p .`

```
```
