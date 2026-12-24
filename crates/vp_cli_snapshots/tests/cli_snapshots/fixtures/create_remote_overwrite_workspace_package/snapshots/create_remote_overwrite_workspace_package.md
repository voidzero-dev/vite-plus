# create_remote_overwrite_workspace_package

Vite+ sets up the new project also when the user removes the files of an existing package first.

## `vp create github:vp-test/template --interactive --no-agent --no-editor --no-hooks -- old`

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

› Where should the new package be added to the monorepo:
  › packages/
    other directory
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

› Target directory "<workspace>/packages/old" is not empty. Please choose how to proceed:
  › Cancel operation
    Remove existing files and continue
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `down`

**→ expect-milestone:** `select:select:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

› Target directory "<workspace>/packages/old" is not empty. Please choose how to proceed:
    Cancel operation
  › Remove existing files and continue
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

```
VITE+ - The Unified Toolchain for the Web

◇ Where should the new package be added to the monorepo:
  packages/

◇ Target directory "<workspace>/packages/old" is not empty. Please choose how to proceed:
  Remove existing files and continue

◇ Generating project…
● Running: vp dlx -- degit vp-test/template old
cloned vp-test/template to old
◇ Monorepo integration...
◇ Code formatted
◇ Scaffolded packages/old
• Node <version>  pnpm <version>
→ Next: cd packages/old && vp run
```

## `vpt print-file packages/old/package.json`

the migration changes the project of the template

```
{
  "name": "template",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "vp build"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```
