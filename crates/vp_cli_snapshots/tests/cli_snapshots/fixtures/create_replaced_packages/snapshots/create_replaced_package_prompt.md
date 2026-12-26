# create_replaced_package_prompt

Without a target, the user selects the new project.

## `vp create starter --interactive --no-agent --no-editor --no-hooks`

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

› Where should the new package be added to the monorepo:
  › packages/
    other directory
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `select:replaced-package:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Generating project…
● Running: node <workspace>/starter-template/index.mjs
› The template replaced existing packages. Which one is the new project?
  › packages/ui
    packages/web
    None of them
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `down`

**→ expect-milestone:** `select:replaced-package:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Generating project…
● Running: node <workspace>/starter-template/index.mjs
› The template replaced existing packages. Which one is the new project?
    packages/ui
  › packages/web
    None of them
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `multiselect:dependency-types:0:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Generating project…
● Running: node <workspace>/starter-template/index.mjs
◇ The template replaced existing packages. Which one is the new project?
  packages/web

◇ Monorepo integration...
› Add workspace dependencies to packages/web?
  › ◻ dependencies
    ◻ devDependencies
    ◻ peerDependencies
    ◻ optionalDependencies
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `enter`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Generating project…
● Running: node <workspace>/starter-template/index.mjs
◇ The template replaced existing packages. Which one is the new project?
  packages/web

◇ Monorepo integration...
◇ Add workspace dependencies to packages/web?
  none

◇ Code formatted
◇ Scaffolded packages/web
• Node <version>  pnpm <version>
→ Next: cd packages/web && vp run
```

## `vpt grep-file packages/web/package.json 'vp build'`

```
packages/web/package.json: found "vp build"
```

## `vpt grep-file packages/ui/package.json 'vite build'`

the migration does not change the sibling

```
packages/ui/package.json: found "vite build"
```
