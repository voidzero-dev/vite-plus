# create_bundled_declares_pnpm

## `vp create @declared:app --package-manager npm --directory app --no-interactive --no-agent --no-editor --no-git --no-hooks`

a bundled template also selects its package manager

```
◇ Scaffolded app
• Node <version>  pnpm <version>
→ Next: cd app && vp run
```

## `vpt print-file app/package.json`

```
{
  "name": "app",
  "private": true,
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@10.18.0"
}
```

## `vp create @declared:mono --package-manager npm --directory mono --no-interactive --no-agent --no-editor --no-git --no-hooks`

so does a bundled monorepo

```
◇ Scaffolded mono
• Node <version>  pnpm <version>
→ Next: cd mono && vp run
```

## `vpt print-file mono/package.json`

```
{
  "name": "mono",
  "private": true,
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@10.18.0"
}
```

## `vpt print-file mono/pnpm-workspace.yaml`

```
packages:
  - packages/*
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: "catalog:"
```
