# migration_existing_lifecycle_config_opt_out

## `git init`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com -c commit.gpgsign=false commit -m init`


## `vp migrate --no-interactive --full --no-hooks --no-agent --no-editor`


## `vpt grep-file AGENTS.md 'OUTDATED CONTENT'`

`--no-agent` keeps the agent instructions unchanged.

```
AGENTS.md: found "OUTDATED CONTENT"
```

## `git config --local core.hooksPath`

`--no-hooks` keeps Git hooks uninstalled.

**Exit code:** 1

```
```

## `vpt stat-file .vite-hooks`

```
.vite-hooks: missing
```
