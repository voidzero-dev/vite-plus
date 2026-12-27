# migration_yarn_lockfile_version_default

A default version comes before the version that the lockfile selects.

## `vp env default yarn@4.12.0 --no-install`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt print-file package.json`

```
{
  "name": "migration-yarn-lockfile-version",
  "private": true,
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```
