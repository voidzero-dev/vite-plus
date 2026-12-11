# berry_recursive_update_from_child

## `vp install`


## `cd packages/app && vp update --recursive --latest is-number@7.0.0 -- --mode skip-build`

recursive update changes every workspace manifest, not just lockfile resolutions

```
➤ YN0000: · Yarn <version>
➤ YN0000: ┌ Resolution step
➤ YN0085: │ + is-number@npm:7.0.0
➤ YN0085: │ - is-number@npm:6.0.0
➤ YN0000: └ Completed
➤ YN0000: ┌ Fetch step
➤ YN0013: │ A package was added to the project (+ <size> KiB).
➤ YN0000: └ Completed
➤ YN0000: ┌ Link step
➤ YN0000: └ Completed
➤ YN0000: · Done in <duration>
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
    "is-number": "7.0.0"
  }
}
{
  "name": "app",
  "version": "1.0.0",
  "dependencies": {
    "is-number": "7.0.0"
  }
}
{
  "name": "utils",
  "version": "1.0.0",
  "dependencies": {
    "is-number": "7.0.0"
  }
}
```
