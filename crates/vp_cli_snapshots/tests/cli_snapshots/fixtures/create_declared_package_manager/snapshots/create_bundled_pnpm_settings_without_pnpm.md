# create_bundled_pnpm_settings_without_pnpm

## `vpt rm ../home/.vite-plus/config.json`

the global install's config is the local CLI's only sign of a global install


## `vpt chmod +x system-bin/npm`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp create @declared:settings --directory settings --no-interactive --no-agent --no-editor --no-git --no-hooks`

a `pnpm-workspace.yaml` that has only settings does not select pnpm

```
◇ Scaffolded settings
• Node <version>  npm <version>
→ Next: cd settings && vp run
```

## `vpt print-file settings/package.json`

```
{
  "name": "settings",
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
      "onFail": "download"
    }
  }
}
```
