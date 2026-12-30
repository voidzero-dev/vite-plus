# npm_global_install_tarball

Link the commands of a package from a tarball or a `file:` spec, as `vp install -g` does.

## `npm pack --silent ./npm-global-dot-pkg`

```
npm-global-dot-pkg-1.0.0.tgz
```

## `npm install -g ./npm-global-dot-pkg-1.0.0.tgz`

```

added 1 package in <duration>
Linked 'npm-global-dot-cli' to <home>/.vite-plus/bin/npm-global-dot-cli
```

## `npm-global-dot-cli`

```
npm-global-dot-cli works
```

## `npm uninstall -g npm-global-dot-pkg`


## `npm install -g npm-global-dot-pkg-1.0.0.tgz`

npm reads a bare tarball name as a file

```

added 1 package in <duration>
Linked 'npm-global-dot-cli' to <home>/.vite-plus/bin/npm-global-dot-cli
```

## `npm uninstall -g npm-global-dot-pkg`


## `npm install -g file:npm-global-dot-pkg`

```

added 1 package in <duration>
Linked 'npm-global-dot-cli' to <home>/.vite-plus/bin/npm-global-dot-cli
```

## `npm uninstall -g npm-global-dot-pkg`


## `vp install -g npm-global-dot-pkg-1.0.0.tgz`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
 Installed npm-global-dot-pkg 1.0.0
  Bins: npm-global-dot-cli
```

## `npm-global-dot-cli`

```
npm-global-dot-cli works
```
