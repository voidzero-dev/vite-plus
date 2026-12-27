# migration_existing_lifecycle_config

## `git init`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com -c commit.gpgsign=false commit -m init`


## `vp migrate --no-interactive`

A plain upgrade defers hook and agent setup to `vp migrate --full`.

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  0.1.20 → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt grep-file AGENTS.md 'OUTDATED CONTENT'`

The install's `prepare` script must not rewrite the agent instructions.

```
AGENTS.md: found "OUTDATED CONTENT"
```

## `git config --local core.hooksPath`

The install's `prepare` script must not install Git hooks.

**Exit code:** 1

```
```

## `vpt stat-file .vite-hooks`

```
.vite-hooks: missing
```
