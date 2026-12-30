# migration_repeat_with_older_system_pnpm

## `vpt write-file pnpm-lock.yaml 'lockfileVersion: '\''9.0'\''
'`


## `vpt json-edit package.json devDependencies '{"@cloudflare/vitest-plugin":"1.8.4","vitest":"^5.0.0"}'`


## `vp migrate --no-interactive`


## `vpt print-file package.json`

the latest pnpm gives the Vite+ core to the `vite` peer of Vitest

```
{
  "devDependencies": {
    "@cloudflare/vitest-plugin": "1.8.4",
    "vitest": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "migration-repeat-without-package-manager",
  "scripts": {
    "prepare": "vp config"
  }
}
```

## `vpt rm ../home/.vite-plus/config.json`

the global install's config is the local CLI's only sign of a global install


## `vpt chmod +x system-bin/pnpm`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp migrate --no-interactive`

pnpm before 11.18.0 needs a direct `vite` for that

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite   → <version>
• Package manager settings configured
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "@cloudflare/vitest-plugin": "1.8.4",
    "vite": "catalog:",
    "vitest": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "migration-repeat-without-package-manager",
  "scripts": {
    "prepare": "vp config"
  }
}
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```
