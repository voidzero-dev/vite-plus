# pnpm_optional_vite_peer_without_auto_install

A workspace member with an optional public Vite peer resolves the same Vite and Vitest as Vite+ with automatic peer installation disabled.

## `vpt json-edit package.json packageManager pnpm@10.33.0`


## `vpt replace-file-content pnpm-workspace.yaml 'autoInstallPeers: true' 'autoInstallPeers: false
resolvePeersFromWorkspaceRoot: false'`


## `vpt json-edit packages/utils/package.json peerDependencies.vite ^7`


## `vpt json-edit packages/utils/package.json peerDependenciesMeta.vite.optional true`


## `vpt json-edit packages/utils/package.json devDependencies.@vitest/ui 5.1.2`


## `vpt json-edit packages/app/package.json devDependencies.tsrs 7.1.0-beta.tsrs9`


## `vpt json-edit packages/utils/package.json devDependencies.tsrs 7.1.0-beta.tsrs9`


## `vp migrate --no-interactive`


## `vp install --ignore-scripts`


## `vpt grep-file pnpm-lock.yaml 'autoInstallPeers: false'`

```
pnpm-lock.yaml: found "autoInstallPeers: false"
```

## `vpt print-file packages/utils/package.json`

```
{
  "devDependencies": {
    "@vitest/ui": "catalog:",
    "tsrs": "7.1.0-beta.tsrs9",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  },
  "name": "utils",
  "peerDependencies": {
    "vite": "^7"
  },
  "peerDependenciesMeta": {
    "vite": {
      "optional": true
    }
  },
  "private": true,
  "type": "module"
}
```

## `node check-identity.mjs`

```
All packages share one Vite+, bundled Vite, and Vitest instance
```
