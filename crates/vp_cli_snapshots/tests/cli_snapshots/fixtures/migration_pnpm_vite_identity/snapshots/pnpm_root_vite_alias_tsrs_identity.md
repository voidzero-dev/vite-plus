# pnpm_root_vite_alias_tsrs_identity

A root Vite alias to core without tsrs and a member with its own tsrs resolve one core and one Vitest, because core ships tsrs as a dependency and not as an optional peer (#3742).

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

## `node check-identity.mjs --root-vite-alias`

```
All packages share one Vite+, bundled Vite, and Vitest instance
```
