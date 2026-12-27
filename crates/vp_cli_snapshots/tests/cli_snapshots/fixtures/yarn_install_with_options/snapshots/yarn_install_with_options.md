# yarn_install_with_options

## `vp run install`

```
$ vp install --prod ⊘ cache disabled
yarn install <version>
info No lockfile found.
[1/4] Resolving packages...
[2/4] Fetching packages...
[3/4] Linking dependencies...
[4/4] Building fresh packages...

success Saved lockfile.

Done in <duration>.
```

## `vpt list-dir node_modules`

```
tslib
```

## `vp run install`

install again hit cache

```
$ vp install --prod ⊘ cache disabled
yarn install <version>
[1/4] Resolving packages...
success Already up-to-date.

Done in <duration>.
```

## `vpt json-edit package.json packageManager yarn@2.4.2`


## `vp install --fix-lockfile`

Reject lockfile refresh before Yarn 4.

**Exit code:** 1

```
yarn < 4 does not support --fix-lockfile.
```
