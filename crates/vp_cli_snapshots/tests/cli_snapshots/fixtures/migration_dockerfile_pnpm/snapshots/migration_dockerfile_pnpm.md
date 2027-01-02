# migration_dockerfile_pnpm

The lockfile now depends on `pnpm-workspace.yaml`, which the Dockerfile does not copy before its install. Migration says so once and does not edit the Dockerfile.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied
! Warnings:
  - pnpm skipped build scripts for esbuild. Run `vp pm approve-builds` to approve or deny them.
→ Manual follow-up:
  - `pnpm install --frozen-lockfile` now needs `pnpm-workspace.yaml` next to `pnpm-lock.yaml`, and pnpm <version> or later. Check these files, which name only the lockfile: "Dockerfile"
```

## `vpt print-file Dockerfile`

```
FROM node:24-alpine
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm run build
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
