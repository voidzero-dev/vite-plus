# create_remote_in_pinned_monorepo

## `vpt write-file package.json '{"name":"root","private":true,"packageManager":"pnpm@10.18.0+sha512.e804f889f1cecc40d572db084eec3e4881739f8dec69c0ff10d2d1beff9a4e309383ba27b5b750059d7f4c149535b6cd0d2cb1ed3aeb739239a4284a68f40cfa"}'`


## `vpt write-file pnpm-workspace.yaml 'packages:
  - packages/*
'`


## `vp create vp-test-package-manager --no-interactive --no-agent --no-editor --no-hooks -- demo`

the hash of the monorepo also verifies the pnpm that runs the template

```
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager demo
◇ Monorepo integration...
● Formatting code...
● Code formatted
◇ Scaffolded packages/demo
• Node <version>  pnpm <version>
→ Next: cd packages/demo && vp run
```

## `node -p 'fs.readdirSync('\''../home/.vite-plus/package_manager/pnpm/.cache-v1/10.18.0'\'').map((key) => key.slice(0, 2))'`

`vp install` finds the same download

```
[ 'p-' ]
```
