# create_formats_changed_pnpm_workspace_file

The catalog entry that creation adds to a Vite+ workspace follows the format configuration of the root.

## `vp install`


## `vp create vitest-app --no-interactive --no-agent --no-editor --no-hooks`


## `vpt print-file pnpm-workspace.yaml`

```
packages:
    - apps/*
catalog:
    vite-plus: "*"
    "@vitest/utils": <version>
```

## `vp fmt --check pnpm-workspace.yaml`

```
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```
