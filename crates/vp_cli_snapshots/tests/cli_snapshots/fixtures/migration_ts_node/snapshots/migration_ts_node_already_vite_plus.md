# migration_ts_node_already_vite_plus

## `vpt json-edit package.json devDependencies.vite-plus latest`


## `vpt json-edit package.json scripts.checked 'ts-node ./scripts/seed.ts'`


## `vp migrate --no-interactive`

a plain upgrade leaves ts-node migration to --full

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
• Skipped editor, hooks, and lint setup. Run `vp migrate --full` to apply them.
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vp migrate --no-interactive --full --no-hooks --no-agent --no-editor`

--full migrates transpile-only scripts on an existing Vite+ project

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
● ts-node scripts detected. Auto-migrating supported commands to Vite+...
◇ Updated . to Vite+ <version>
• Node <version>  pnpm
• Dependencies:
    vite   → <version>
• ts-node scripts migrated to Vite+
! Warnings:
  - Kept ts-node in package.json scripts "checked": this ts-node command type-checks before execution; `vpx` does not type-check. Keep a separate type-check command before changing this script.
  - Kept the ts-node devDependency in package.json: `scripts` in package.json still uses ts-node.
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "ts-node": "file:.fixture/ts-node",
    "typescript": "file:.fixture/typescript",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "migration-ts-node",
  "scripts": {
    "checked": "ts-node ./scripts/seed.ts",
    "env-loader": "NODE_OPTIONS='--import vite-plus/register' node ./scripts/seed.ts",
    "loader": "node --import vite-plus/register ./scripts/seed.ts",
    "register": "node --import=vite-plus/register ./scripts/seed.ts",
    "seed": "vpx ./scripts/seed.ts"
  },
  "type": "module"
}
```

## `vp run seed`

```
$ vpx ./scripts/seed.ts ⊘ cache disabled
ready
```

## `vp migrate --no-interactive`

the type-checking command that --full kept does not bring back the --full hint

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```
