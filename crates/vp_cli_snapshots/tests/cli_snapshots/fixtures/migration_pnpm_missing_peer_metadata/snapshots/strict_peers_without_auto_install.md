# strict_peers_without_auto_install

A library with a required Vitest peer can bootstrap with strict peers and automatic peer installation disabled.

## `vpt write-file pnpm-workspace.yaml 'strictPeerDependencies: true
autoInstallPeers: false
'`


## `vpt json-edit library/package.json peerDependencies.vitest ^5`


## `vpt stat-file node_modules --assert missing`

```
node_modules: missing
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `pnpm install --frozen-lockfile --ignore-scripts`


## `node -e 'const { createRequire } = require('\''node:module'\''); const fromVitePlus = createRequire(require.resolve('\''vite-plus/package.json'\'')); require('\''node:assert/strict'\'').equal(require.resolve('\''vitest'\''), fromVitePlus.resolve('\''vitest'\''));'`

```
```

## `vpt print-file package.json`

```
{
  "name": "missing-peer-metadata",
  "private": true,
  "type": "module",
  "devDependencies": {
    "library": "file:./library",
    "vite": "catalog:",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  },
  "packageManager": "pnpm@10.33.0"
}
```
