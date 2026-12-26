# command_publish_yarn1

## `vp pm publish --dry-run`

should reject dry-run before Yarn Classic can publish

**Exit code:** 1

```
yarn < 4.9.3 does not support --dry-run.
```

## `vp pm publish --provenance`

should reject provenance before Yarn Classic publishes without an attestation

**Exit code:** 1

```
yarn < 4.9.0 does not support --provenance.
```

## `vp pm publish --force -- --help`

should reject force rather than silently ignore it

**Exit code:** 1

```
yarn does not support --force.
```

## `vp pm publish --recursive`

should reject workspace publishing rather than use npm

**Exit code:** 1

```
yarn does not support --recursive.
```

## `vp pm publish --filter app`

should reject workspace selection rather than publish the current package

**Exit code:** 1

```
yarn does not support --filter.
```
