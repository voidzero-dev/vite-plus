# migration_bunfig_inline_array

`mock-publish-times.json` makes `@oxc-project/*` too new for the policy, so the install works only with the exemption. The project starts on Vite 7, which does not depend on these packages: the migration first installs the project as it is.

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  bun <version>
✓ Dependencies installed in <duration>
• 2 config updates applied
```

## `vpt grep-file bunfig.toml '"@zerobyte/*"'`

keeps the project's own entry

```
bunfig.toml: found "\"@zerobyte/*\""
```

## `vpt grep-file bunfig.toml '"@oxlint/binding-linux-x64-gnu"'`

Bun matches exact names only

```
bunfig.toml: found "\"@oxlint/binding-linux-x64-gnu\""
```

## `vpt stat-file node_modules/vite-plus/package.json --assert file`

```
node_modules/vite-plus/package.json: file
```
