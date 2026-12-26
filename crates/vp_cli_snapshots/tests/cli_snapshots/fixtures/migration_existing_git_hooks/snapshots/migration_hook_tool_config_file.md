# migration_hook_tool_config_file

## `git init`


## `vpt write-file .pre-commit-config.yaml 'repos: []
'`


## `vp migrate --no-interactive --hooks`

hooks should be skipped because of the pre-commit config file, also with --hooks

```
VITE+ - The Unified Toolchain for the Web

▲ ⚠ Detected pre-commit (.pre-commit-config.yaml) — skipping git hooks setup. Please configure git hooks manually, see https://viteplus.dev/guide/migrate#git-hook-tools
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied
```

## `git config --local core.hooksPath`

should stay unset

**Exit code:** 1

```
```

## `vpt stat-file .vite-hooks --assert missing`

no Vite+ hooks were added

```
.vite-hooks: missing
```
