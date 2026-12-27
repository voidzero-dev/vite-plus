# create_remote_declares_pnpm

## `vp create vp-test-package-manager --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks -- demo --package-manager pnpm@10.18.0+sha512.e804f889f1cecc40d572db084eec3e4881739f8dec69c0ff10d2d1beff9a4e309383ba27b5b750059d7f4c149535b6cd0d2cb1ed3aeb739239a4284a68f40cfa`

npm runs the template, and pnpm installs the project

```
● npm@latest installing...
● npm@11.11.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager demo --package-manager pnpm@10.18.0+sha512.e804f889f1cecc40d572db084eec3e4881739f8dec69c0ff10d2d1beff9a4e309383ba27b5b750059d7f4c149535b6cd0d2cb1ed3aeb739239a4284a68f40cfa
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
  "packageManager": "pnpm@10.18.0+sha512.e804f889f1cecc40d572db084eec3e4881739f8dec69c0ff10d2d1beff9a4e309383ba27b5b750059d7f4c149535b6cd0d2cb1ed3aeb739239a4284a68f40cfa"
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

## `node -p 'fs.readdirSync('\''../home/.vite-plus/package_manager/pnpm/.cache-v1/10.18.0'\'').map((key) => key.slice(0, 2))'`

the setup and the install share one download, which the hash pins (`p-`)

```
[ 'p-' ]
```
