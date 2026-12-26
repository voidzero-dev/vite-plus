# create_remote_yarn_path

## `vp create vp-test-package-manager --no-interactive --no-agent --no-editor --no-git --no-hooks -- undeclared --lockfile yarn.lock --yarn-path 3.8.7`

the lockfile selects Yarn, and `yarnPath` selects Yarn 3

```
● Using default package manager: pnpm
● pnpm@latest installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager undeclared --lockfile yarn.lock --yarn-path 3.8.7
● yarn@default installing...
● yarn@4.18.1 installed
◆ ✔ Created vite.config.ts in undeclared/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded undeclared
• Node <version>  yarn <version>
→ Next: cd undeclared && vp run
```

## `vpt print-file undeclared/package.json`

Yarn 3 has no catalogs

```
{
  "name": "undeclared",
  "private": true,
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "devEngines": {
    "packageManager": {
      "name": "yarn",
      "version": "<version>",
      "onFail": "download"
    }
  }
}
```

## `node -p require('./undeclared/package.json').devEngines.packageManager.version`

the pin names the Yarn that starts `yarnPath`, which the setup downloaded

```
4.18.1
```

## `vpt print-file undeclared/.yarnrc.yml`

Yarn 3 rejects `npmPreapprovedPackages`

```
yarnPath: .yarn/releases/yarn-3.8.7.cjs
nodeLinker: node-modules
```

## `cd undeclared && vp install`

the fake Yarn 3 only prints its version

```
3.8.7
```

## `node -p fs.readdirSync('../home/.vite-plus/package_manager/yarn/.cache-v1')`

the install downloads no other Yarn

```
[ '4.18.1' ]
```

## `vp create vp-test-package-manager --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks -- declared --package-manager yarn@4.18.1 --yarn-path 3.8.7`

a declared Yarn 4 also hands over to Yarn 3

```
● npm@latest installing...
● npm@11.11.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager declared --package-manager yarn@4.18.1 --yarn-path 3.8.7
● yarn@4.18.1 installing...
● yarn@4.18.1 installed
◆ ✔ Created vite.config.ts in declared/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded declared
• Node <version>  yarn <version>
→ Next: cd declared && vp run
```

## `vpt print-file declared/package.json`

```
{
  "name": "declared",
  "private": true,
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "packageManager": "yarn@4.18.1"
}
```

## `vpt print-file declared/.yarnrc.yml`

```
yarnPath: .yarn/releases/yarn-3.8.7.cjs
nodeLinker: node-modules
```
