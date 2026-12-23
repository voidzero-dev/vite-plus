# unsupported_package_manager_shims

## `node -p 'process.version === `v22.23.4`'`

Node.js does not need the package manager of the project. Snapshots mask versions, so compare first.

```
true
```

## `node assert-npm.cjs`

npm and npx come from the selected Node.js, as in a project that declares no package manager

```
npm and npx use the npm of Node.js
```

## `vpt json-edit package.json packageManager vlt@latest`


## `node assert-npm.cjs`

The version rules of packageManager apply only to supported package managers

```
npm and npx use the npm of Node.js
```
