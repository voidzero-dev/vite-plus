# command_update_global_latest_deprecated

`vp update -g --latest` installs the release the `latest` tag names and names its deprecation.

## `vp install -g vp-test-deprecated-latest@1.0.0`

should install 1.0.0


## `vp update -g --latest vp-test-deprecated-latest`

should update to the deprecated 1.1.0 and print the deprecation message

```
info: Updating 1 global package with Node.js <version>
 Updated vp-test-deprecated-latest to 1.1.0
  Bins: vp-test-deprecated-latest
warn: vp-test-deprecated-latest@1.1.0 is deprecated: Accidentally published; use 1.0.0
```

## `vp-test-deprecated-latest`

should run 1.1.0

```
vp-test-deprecated-latest 1.1.0
```
