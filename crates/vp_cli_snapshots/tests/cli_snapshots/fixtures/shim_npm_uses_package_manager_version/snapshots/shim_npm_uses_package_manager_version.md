# shim_npm_uses_package_manager_version

## `vp env exec node -p 'process.version === `v20.20.2`'`

Ensure Node.js is installed first. Snapshots mask versions, so compare first.

```
true
```

## `node assert-npm.cjs 10.9.4`

npm and npx shims resolve the pinned packageManager version

```
npm and npx shims use the pinned packageManager version
```
