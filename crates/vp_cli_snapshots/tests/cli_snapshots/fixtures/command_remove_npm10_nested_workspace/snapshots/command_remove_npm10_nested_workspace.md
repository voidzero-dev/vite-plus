# command_remove_npm10_nested_workspace

## `cd suite/packages/app && vp remove -w testnpm2 -- --no-audit`

Remove testnpm2 only from the suite root.

```

added 4 packages in <duration>
```

## `cd suite/packages/app && vp remove -r test-vite-plus-install -- --no-audit`

Remove test-vite-plus-install from the suite root and its workspaces.

```

removed 1 package in <duration>
```

## `vpt print-file suite/package.json suite/packages/app/package.json suite/packages/utils/package.json`

```
{
  "name": "suite",
  "version": "1.0.0",
  "workspaces": [
    "packages/*"
  ],
  "packageManager": "npm@10.9.4"
}
{
  "name": "app",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "1.0.1"
  }
}
{
  "name": "utils",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "1.0.1"
  }
}
```

## `vpt print-file package.json`

The outer manifest is unchanged.

```
{
  "name": "outer",
  "private": true,
  "workspaces": [
    "suite"
  ],
  "dependencies": {
    "test-vite-plus-install": "1.0.0",
    "testnpm2": "1.0.1"
  }
}
```

## `vpt list-dir .`

The outer workspace gets no lockfile.

```
package.json
pnpm-workspace.yaml
suite
```
