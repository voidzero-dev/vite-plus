# create_bundled_declares_hash

## `vp create @declared:hash --package-manager npm --directory hash --no-interactive --no-agent --no-editor --no-git --no-hooks`

the hash verifies this pnpm, because the registry gives no integrity

```
◇ Scaffolded hash
• Node <version>  pnpm <version>
→ Next: cd hash && vp run
```

## `node -p 'fs.readdirSync('\''../home/.vite-plus/package_manager/pnpm/.cache-v1/10.99.0'\'').map((key) => key.slice(0, 2))'`

`vp install` finds the download that the hash pins (`p-`)

```
[ 'p-' ]
```
