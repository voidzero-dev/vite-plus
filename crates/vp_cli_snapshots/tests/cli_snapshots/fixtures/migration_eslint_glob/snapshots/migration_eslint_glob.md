# migration_eslint_glob

## `vp migrate --no-interactive`

migration should convert eslint globs to directories and warn

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 4 config updates applied
• ESLint rules migrated to Oxlint
! Warnings:
  - package.json script "lint" passed "{src,apps,libs,test}/**/*.ts" to ESLint. Oxlint does not expand glob patterns, so migration replaced them with the directories they select; vp lint now covers every lintable file under those directories. Review the script.
  - package.json script "lint:fix" passed "{src,apps,libs,test}/**/*.ts" to ESLint. Oxlint does not expand glob patterns, so migration replaced them with the directories they select; vp lint now covers every lintable file under those directories. Review the script.
  - package.json script "lint:leftover" passes "**/*.ts" that vp lint cannot expand: Oxlint accepts only files and directories, not glob patterns, and these have no directory prefix to select instead. Update the script to pass explicit paths or directories.
```

## `vpt print-file package.json`

check glob scripts rewritten to directory paths, leftover glob kept

```
{
  "name": "migration-eslint-glob",
  "private": true,
  "scripts": {
    "lint": "vp lint src apps libs test --max-warnings=0",
    "lint:fix": "vp lint src apps libs test --fix",
    "lint:leftover": "vp lint \"**/*.ts\"",
    "prepare": "vp config"
  },
  "devDependencies": {
    "vite-plus": "catalog:"
  }
}
```

## `vp run lint`

migrated brace-glob lint script must find the source files

```
VITE+ - The Unified Toolchain for the Web

$ vp lint src apps libs test --max-warnings=0 ⊘ cache disabled
Found 0 warnings and 0 errors.
Finished in <duration> on 4 files with <n> rules using <n> threads.
```
