# create_remote_declares_pnpm

## `vp create vp-test-package-manager --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks -- demo --package-manager pnpm@10.18.0`

npm runs the template, and pnpm installs the project

```
● npm@latest installing...
● npm@11.11.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager demo --package-manager pnpm@10.18.0
● pnpm@10.18.0 installing...
● pnpm@10.18.0 installed
◆ ✔ Created vite.config.ts in demo/vite.config.ts
● Installing dependencies...
● Dependencies installed
● Formatting code...
● Code formatted
◇ Scaffolded demo
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: cd demo && vp run
```

## `vpt print-file demo/package.json`

the project uses the pnpm catalog

```
{
  "name": "demo",
  "private": true,
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@10.18.0"
}
```

## `vpt print-file demo/pnpm-workspace.yaml`

```
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: "catalog:"
```

## `vpt stat-file demo/package-lock.json demo/pnpm-lock.yaml`

```
demo/package-lock.json: missing
demo/pnpm-lock.yaml: file
```
