# pnpm_optional_vite_peer_without_auto_install

With automatic peer installation disabled, a member with an optional public Vite peer and its own tsrs, and a root Vite alias to core without tsrs, resolve the same Vite and Vitest as Vite+ (#3742).

## `vpt json-edit package.json packageManager pnpm@10.33.0`


## `vpt replace-file-content pnpm-workspace.yaml 'autoInstallPeers: true' 'autoInstallPeers: false
resolvePeersFromWorkspaceRoot: false'`


## `vpt json-edit package.json devDependencies.vite npm:@voidzero-dev/vite-plus-core@latest`


## `vpt json-edit packages/utils/package.json peerDependencies.vite ^7`


## `vpt json-edit packages/utils/package.json peerDependenciesMeta.vite.optional true`


## `vpt json-edit packages/utils/package.json devDependencies.@vitest/ui 5.1.2`


## `vpt json-edit packages/utils/package.json devDependencies.tsrs 7.1.0-rc.1`


## `vp migrate --no-interactive`


## `vp install --ignore-scripts`


## `vpt grep-file pnpm-lock.yaml 'autoInstallPeers: false'`

```
pnpm-lock.yaml: found "autoInstallPeers: false"
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "vite-identity-workspace",
  "packageManager": "pnpm@10.33.0",
  "private": true,
  "type": "module"
}
```

## `vpt print-file packages/utils/package.json`

```
{
  "devDependencies": {
    "@vitest/ui": "catalog:",
    "tsrs": "7.1.0-rc.1",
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

## `node check-identity.mjs --root-vite-alias`

```
All packages share one Vite+, bundled Vite, and Vitest instance
```
