# create_yarn1_workspace_dependency

Yarn Classic offers only versioned workspace packages as dependencies and explains why a versionless package is missing.

## `vp create vite:library --interactive --no-agent --no-editor --no-hooks`

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

› Where should the new package be added to the monorepo:
  › packages/
    other directory
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `text:text:`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

› Package name:
  vite-plus-library
```

**← write-key:** `enter`

**→ expect-milestone:** `multiselect:dependency-types:0:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Package name:
  vite-plus-library

● Yarn Classic links a workspace package only when it has a version, so these cannot be added as dependencies: ui
› Add workspace dependencies to packages/vite-plus-library?
  › ◻ dependencies
    ◻ devDependencies
    ◻ peerDependencies
    ◻ optionalDependencies
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `space`

**→ expect-milestone:** `multiselect:dependency-types:0:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Package name:
  vite-plus-library

● Yarn Classic links a workspace package only when it has a version, so these cannot be added as dependencies: ui
› Add workspace dependencies to packages/vite-plus-library?
  › ◼ dependencies
    ◻ devDependencies
    ◻ peerDependencies
    ◻ optionalDependencies
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `multiselect:workspace-dependencies:0:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Package name:
  vite-plus-library

● Yarn Classic links a workspace package only when it has a version, so these cannot be added as dependencies: ui
◇ Add workspace dependencies to packages/vite-plus-library?
  dependencies

› Which packages should be added as dependencies to packages/vite-plus-library?
  › ◻ packages/shared
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `space`

**→ expect-milestone:** `multiselect:workspace-dependencies:0:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Package name:
  vite-plus-library

● Yarn Classic links a workspace package only when it has a version, so these cannot be added as dependencies: ui
◇ Add workspace dependencies to packages/vite-plus-library?
  dependencies

› Which packages should be added as dependencies to packages/vite-plus-library?
  › ◼ packages/shared
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `enter`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Package name:
  vite-plus-library

● Yarn Classic links a workspace package only when it has a version, so these cannot be added as dependencies: ui
◇ Add workspace dependencies to packages/vite-plus-library?
  dependencies

◇ Which packages should be added as dependencies to packages/vite-plus-library?
  packages/shared

◇ Scaffolded packages/vite-plus-library with TypeScript library
• Node <version>  yarn <version>
→ Next: cd packages/vite-plus-library && vp run
```

## `vpt print-file packages/vite-plus-library/package.json`

only the versioned workspace package is added, with a spec Yarn Classic links

```
{
  "name": "vite-plus-library",
  "version": "0.0.0",
  "description": "A starter for creating a TypeScript package.",
  "homepage": "https://github.com/author/library#readme",
  "bugs": {
    "url": "https://github.com/author/library/issues"
  },
  "license": "MIT",
  "author": "Author Name <author.name@mail.com>",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/author/library.git"
  },
  "files": [
    "dist"
  ],
  "type": "module",
  "exports": {
    ".": "./dist/index.mjs",
    "./package.json": "./package.json"
  },
  "publishConfig": {
    "access": "public"
  },
  "scripts": {
    "build": "vp pack",
    "dev": "vp pack --watch",
    "test": "vp test",
    "check": "vp check",
    "prepublishOnly": "vp run build"
  },
  "dependencies": {
    "shared": "*"
  },
  "devDependencies": {
    "@types/node": "^26.6.12",
    "typescript": "^7.0.2",
    "vite-plus": "<version>"
  }
}
```
