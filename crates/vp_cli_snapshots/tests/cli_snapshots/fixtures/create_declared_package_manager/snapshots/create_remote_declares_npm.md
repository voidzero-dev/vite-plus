# create_remote_declares_npm

## `vp create vp-test-package-manager --no-interactive --no-agent --no-editor --no-git --no-hooks -- demo --dev-engines npm@10.9.9`

pnpm, the default, runs the template, and npm installs the project

```
● Using default package manager: pnpm
● pnpm@latest installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager demo --dev-engines npm@10.9.9
● npm@10.9.9 installing...
● npm@10.9.9 installed
◆ ✔ Created vite.config.ts in demo/vite.config.ts
● Installing dependencies...
● Dependencies installed
● Formatting code...
● Code formatted
◇ Scaffolded demo
• Node <version>  npm <version>
✓ Dependencies installed in <duration>
→ Next: cd demo && vp run
```

## `vpt print-file demo/package.json`

npm accepts the dependency versions

```
{
  "name": "demo",
  "private": true,
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "devEngines": {
    "packageManager": {
      "name": "npm",
      "version": "<version>",
      "onFail": "error"
    }
  }
}
```

## `vpt stat-file demo/package-lock.json demo/pnpm-lock.yaml demo/pnpm-workspace.yaml`

```
demo/package-lock.json: file
demo/pnpm-lock.yaml: missing
demo/pnpm-workspace.yaml: missing
```

## `cd demo && vp install --silent`

a later install also works

```
```
