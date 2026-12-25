# berry_recursive_update_all_from_child

## `vp install`


## `cd packages/app && vp update --recursive --latest`

reject --latest without package names, because updating everything rewrites catalog references

**Exit code:** 1

```
yarn >= 2 requires package names with --latest, such as `vp update react --latest`.
```

## `vpt print-file package.json packages/app/package.json packages/utils/package.json`

```
{
  "name": "root",
  "private": true,
  "packageManager": "yarn@4.10.3",
  "workspaces": [
    "packages/*"
  ],
  "dependencies": {
    "is-number": "6.0.0"
  }
}
{
  "name": "app",
  "version": "1.0.0",
  "dependencies": {
    "is-number": "6.0.0"
  }
}
{
  "name": "utils",
  "version": "1.0.0",
  "dependencies": {
    "is-number": "6.0.0"
  }
}
```
