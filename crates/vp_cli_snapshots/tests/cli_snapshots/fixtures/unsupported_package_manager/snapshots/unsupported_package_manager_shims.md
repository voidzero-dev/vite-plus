# unsupported_package_manager_shims

## `node -p 'process.version === `v22.23.4`'`

Node.js does not need the package manager of the project. Snapshots mask versions, so compare first.

```
true
```

## `npm --version`

The npm and npx shims select no package manager, as in a project that declares none

```
<version>
```

## `npx --version`

```
<version>
```

## `node assert-npm.cjs`

A Node.js child inherits the npm and npx of the selected Node.js

```
Node.js children inherit the npm and npx of Node.js
```

## `vpt json-edit package.json packageManager vlt@latest`


## `npm --version`

The version rules of packageManager apply only to supported package managers

```
<version>
```

## `node assert-npm.cjs`

```
Node.js children inherit the npm and npx of Node.js
```
