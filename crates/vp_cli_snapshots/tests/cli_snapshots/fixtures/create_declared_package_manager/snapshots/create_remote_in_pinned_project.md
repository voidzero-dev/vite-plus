# create_remote_in_pinned_project

## `vpt mkdir parent`


## `vpt write-file parent/package.json '{"name":"parent","packageManager":"pnpm@10.18.0+sha512.e804f889f1cecc40d572db084eec3e4881739f8dec69c0ff10d2d1beff9a4e309383ba27b5b750059d7f4c149535b6cd0d2cb1ed3aeb739239a4284a68f40cfa"}'`


## `cd parent && vp create vp-test-package-manager --no-interactive --no-agent --no-editor --no-git --no-hooks -- demo`

the new project gets the pnpm version of the project around it, without its hash

```
● pnpm@10.18.0 installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager demo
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

## `vpt print-file parent/demo/package.json`

```
{
  "name": "demo",
  "private": true,
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "devEngines": {
    "packageManager": {
      "name": "pnpm",
      "version": "<version>",
      "onFail": "download"
    }
  }
}
```

## `node -p 'fs.readdirSync('\''../home/.vite-plus/package_manager/pnpm/.cache-v1/10.18.0'\'').map((key) => key.slice(0, 2))'`

the setup, the template, and the install share one download

```
[ 'r-' ]
```
