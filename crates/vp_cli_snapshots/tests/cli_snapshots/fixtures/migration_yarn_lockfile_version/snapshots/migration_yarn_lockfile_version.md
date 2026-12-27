# migration_yarn_lockfile_version

Migrate for the Yarn version that `vp install` uses. Only Yarn 2+ supports `catalog:`.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the Yarn 1 lockfile selects Yarn 1


## `vpt print-file package.json`

```
{
  "name": "migration-yarn-lockfile-version",
  "private": true,
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```
