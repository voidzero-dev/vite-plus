# migration_typescript_prerelease_pin_npm_first

A first migration replaces the direct vite dependency with the core alias, so it must also upgrade the typescript@7.1.1-rc pin that core rejects. The workspace member has its own typescript@7.1.0-beta install, which a clean install must replace with the upgraded compiler. A second migration then changes nothing.

## `npm install --ignore-scripts`


## `vp migrate --no-interactive --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    typescript                 7.1.1-rc   → 7.1.2
    typescript (packages/lib)  7.1.0-beta → 7.1.2
✓ Dependencies installed in <duration>
• 1 config update applied
```

## `npm install --ignore-scripts`


## `vpt cp package.json package.json.before`


## `vpt cp package-lock.json package-lock.json.before`


## `vp migrate --no-interactive --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `node -e 'const fs = require("node:fs"); const { deepEqual } = require("node:assert/strict"); for (const file of ["package.json", "package-lock.json"]) deepEqual(fs.readFileSync(file), fs.readFileSync(file + ".before"));'`

The second migration leaves the manifest and the lockfile byte-for-byte unchanged.

```
```

## `npm ci --ignore-scripts`


## `npm run compiler --workspace=lib --silent`

After a clean install from the lockfile, the member runs the upgraded compiler.

```
Version 7.1.2
```

## `npm ls typescript`

```
migration-typescript-prerelease-pin-npm@ <workspace>
-- lib@ -> ./packages/lib
| `-- typescript@7.1.2 deduped
-- typescript@7.1.2
`-- vite@npm:@voidzero-dev/vite-plus-core@<version>
  `-- typescript@7.1.2 deduped
```

## `vpt print-file package.json`

```
{
  "name": "migration-typescript-prerelease-pin-npm",
  "private": true,
  "workspaces": [
    "packages/*"
  ],
  "type": "module",
  "devDependencies": {
    "typescript": "7.1.2",
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "packageManager": "npm@11.21.3"
}
```
