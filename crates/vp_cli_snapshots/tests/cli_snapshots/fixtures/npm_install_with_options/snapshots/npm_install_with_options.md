# npm_install_with_options

## `vp run install`

https://docs.npmjs.com/cli/v10/commands/npm-install

```
$ vp install --prod --silent ⊘ cache disabled
```

## `vpt list-dir node_modules`

```
@oxlint
tslib
```

## `vp run install`

install again hit cache

```
$ vp install --prod --silent ⊘ cache disabled
```

## `vp run --last-details`

```

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    Vite+ Task Runner • Execution Summary
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Statistics:   1 task • 0 cache hits • 0 cache misses • 1 cache disabled
Performance:  no task has caching enabled

Task Details:
────────────────────────────────────────────────
  [1] npm-install-with-options#install: $ vp install --prod --silent ✓
      → Cache disabled in task configuration
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

## `vpt json-edit package.json packageManager npm@7.13.0`


## `vp install --filter app`

Reject workspace selection before npm 7.14.0.

**Exit code:** 1

```
npm < 7.14.0 does not support --filter.
```

## `vpt json-edit package.json packageManager npm@8.0.0`


## `vp install --workspace-root`

Reject workspace root inclusion before npm 8.1.0.

**Exit code:** 1

```
npm < 8.1.0 does not support --workspace-root.
```
