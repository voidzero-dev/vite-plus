# npm_update_and_unlink_from_workspace_member

## `vp remove testnpm2 -w --filter=app -- --no-audit`


## `vp add testnpm2@1.0.0 --filter=@vite-plus-test/utils -- --no-audit`


## `cd packages/app && vp update -r testnpm2 -- --save --no-audit`

Only utils has testnpm2, and it is updated.

```

added 1 package, and removed 1 package in <duration>
```

## `cd packages/app && vp unlink -r testnpm2 -- --no-audit`

Remove it from utils too.

```

removed 1 package in <duration>
```

## `vpt print-file packages/utils/package.json`

```
{
  "name": "@vite-plus-test/utils",
  "version": "1.0.0"
}
```
