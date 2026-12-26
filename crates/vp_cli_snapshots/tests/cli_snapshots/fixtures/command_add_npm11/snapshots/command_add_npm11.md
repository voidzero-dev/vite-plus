# command_add_npm11

## `vp add testnpm2 -D -- --no-audit`

should add package as dev dependencies

```

added 1 package in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-add-npm11",
  "version": "1.0.0",
  "packageManager": "npm@11.6.2",
  "devDependencies": {
    "testnpm2": "^1.0.1"
  }
}
```

## `vp add testnpm2 test-vite-plus-install --allow-build=test-vite-plus-install -- --no-audit`

reject unsupported --allow-build without adding packages

**Exit code:** 1

```
npm does not support --allow-build.
```

## `vpt print-file package.json`

```
{
  "name": "command-add-npm11",
  "version": "1.0.0",
  "packageManager": "npm@11.6.2",
  "devDependencies": {
    "testnpm2": "^1.0.1"
  }
}
```

## `vp install test-vite-plus-package@1.0.0 --save-peer -- --no-audit`

should install package alias for add

```
VITE+ - The Unified Toolchain for the Web

added 1 package in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-add-npm11",
  "version": "1.0.0",
  "packageManager": "npm@11.6.2",
  "devDependencies": {
    "testnpm2": "^1.0.1"
  },
  "peerDependencies": {
    "test-vite-plus-package": "^1.0.0"
  }
}
```

## `vp add test-vite-plus-package-optional -O -- --no-audit`

should add package as optional dependencies

```

added 1 package in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-add-npm11",
  "version": "1.0.0",
  "packageManager": "npm@11.6.2",
  "devDependencies": {
    "testnpm2": "^1.0.1"
  },
  "peerDependencies": {
    "test-vite-plus-package": "^1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "^1.0.0"
  }
}
```

## `vp add test-vite-plus-package-optional -- --loglevel=warn --no-audit`

support pass through arguments

```

up to date in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-add-npm11",
  "version": "1.0.0",
  "packageManager": "npm@11.6.2",
  "devDependencies": {
    "testnpm2": "^1.0.1"
  },
  "peerDependencies": {
    "test-vite-plus-package": "^1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "^1.0.0"
  }
}
```
