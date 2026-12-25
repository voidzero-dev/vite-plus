# command_update_npm10

## `vp update testnpm2 -- --no-audit`

should update package within semver range

```

added 3 packages in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-npm",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "*"
  },
  "devDependencies": {
    "test-vite-plus-package": "*"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*"
  },
  "packageManager": "npm@10.9.2"
}
```

## `vp up testnpm2 --latest -- --no-audit`

reject unsupported --latest without updating dependencies

**Exit code:** 1

```
npm does not support --latest. Run `vp add <pkg>@latest` instead. Keep `--filter` if you used it. For an npm alias, run `vp add <alias>@npm:<pkg>@latest`.
```

## `vpt print-file package.json`

```
{
  "name": "command-update-npm",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "*"
  },
  "devDependencies": {
    "test-vite-plus-package": "*"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*"
  },
  "packageManager": "npm@10.9.2"
}
```

## `vp update -D -- --no-audit`

preserve npm's native inclusion of dev dependencies

```

up to date in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-npm",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "*"
  },
  "devDependencies": {
    "test-vite-plus-package": "*"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*"
  },
  "packageManager": "npm@10.9.2"
}
```

## `vp update -P --no-save -- --no-audit`

preserve npm's production inclusion and no-save options

```

up to date in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-npm",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "*"
  },
  "devDependencies": {
    "test-vite-plus-package": "*"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*"
  },
  "packageManager": "npm@10.9.2"
}
```

## `vp rm testnpm2`

prepare an optional dependency

```

removed 1 package, and audited 3 packages in <duration>

found 0 vulnerabilities
```

## `vp add testnpm2@1.0.0 -O -- --no-audit`

```

added 1 package in <duration>
```

## `vp update --no-optional -- --no-audit`

preserve npm's native optional dependency exclusion

```
npm warn config optional Use `--omit=optional` to exclude optional dependencies, or
npm warn config `--include=optional` to include them.
npm warn config
npm warn config       Default value does install optional deps unless otherwise omitted.

changed 1 package in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-npm",
  "version": "1.0.0",
  "devDependencies": {
    "test-vite-plus-package": "*"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*",
    "testnpm2": "^1.0.0"
  },
  "packageManager": "npm@10.9.2"
}
```

## `vp update -- --no-audit`

should update all packages but won't change the package.json

```

added 2 packages in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-npm",
  "version": "1.0.0",
  "devDependencies": {
    "test-vite-plus-package": "*"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*",
    "testnpm2": "^1.0.0"
  },
  "packageManager": "npm@10.9.2"
}
```
