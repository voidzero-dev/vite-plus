# migration_already_vite_plus_with_husky_lint_staged

## `git init`


## `vp migrate --no-interactive`

a version-update defers legacy husky/lint-staged setup to --full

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

## `vpt print-file package.json`

husky/lint-staged and prepare are left untouched

```
{
  "name": "migration-already-vite-plus-with-husky-lint-staged",
  "scripts": {
    "prepare": "husky"
  },
  "devDependencies": {
    "husky": "^9.1.7",
    "lint-staged": "^16.2.7",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "lint-staged": {
    "*": "vp check --fix"
  }
}
```

## `vpt stat-file .husky --assert dir`

.husky is kept

```
.husky: dir
```

## `vp migrate --hooks --no-interactive`

--hooks still preserves a detected Husky setup

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
▲ ⚠ Detected Husky — leaving its hooks, configuration, and dependencies unchanged. Migrate Husky manually before enabling Vite+ hooks.
This project is already using Vite+! Happy coding!
```

## `vp migrate --hooks --no-interactive --strict`

Setup warnings about the package manager and Husky do not fail a strict migration.

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
▲ ⚠ Detected Husky — leaving its hooks, configuration, and dependencies unchanged. Migrate Husky manually before enabling Vite+ hooks.
This project is already using Vite+! Happy coding!
```

## `vpt print-file package.json`

Husky and lint-staged metadata should remain

```
{
  "name": "migration-already-vite-plus-with-husky-lint-staged",
  "scripts": {
    "prepare": "husky"
  },
  "devDependencies": {
    "husky": "^9.1.7",
    "lint-staged": "^16.2.7",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "lint-staged": {
    "*": "vp check --fix"
  }
}
```

## `vpt print-file .husky/pre-commit`

the Husky hook should remain unchanged

```
npx lint-staged
```

## `vpt stat-file .husky --assert dir`

.husky should remain

```
.husky: dir
```
