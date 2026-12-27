# npm_global_uninstall_other_node_version

## `NPM_CONFIG_PREFIX=${workspace}/node-24 npm install -g ./npm-global-prefix-pkg`

Each Node.js version has its own npm prefix

```

added 1 package in <duration>
Linked 'npm-global-prefix-cli' to <home>/.vite-plus/bin/npm-global-prefix-cli
```

## `VP_NODE_VERSION=26.12.1 NPM_CONFIG_PREFIX=${workspace}/node-26 npm install -g ./npm-global-prefix-pkg`

The link now runs the copy of Node.js 26

```

added 1 package in <duration>
note: Moving 'npm-global-prefix-cli' from Node.js <version> to 26.12.1
Linked 'npm-global-prefix-cli' to <home>/.vite-plus/bin/npm-global-prefix-cli
```

## `NPM_CONFIG_PREFIX=${workspace}/node-24 npm uninstall -g npm-global-prefix-pkg`

This removes only the copy of Node.js 24

```

removed 1 package in <duration>
```

## `vpt stat-file node-24/lib/node_modules/npm-global-prefix-pkg --assert missing`

```
node-24/lib/node_modules/npm-global-prefix-pkg: missing
```

## `npm-global-prefix-cli`

```
npm-global-prefix-cli works
```

## `VP_NODE_VERSION=26.12.1 NPM_CONFIG_PREFIX=${workspace}/node-26 npm uninstall -g npm-global-prefix-pkg`

This removes the copy that the link runs

```

removed 1 package in <duration>
Removed link 'npm-global-prefix-cli' from <home>/.vite-plus/bin/npm-global-prefix-cli
```

## `vpt stat-file $VP_HOME/bin/npm-global-prefix-cli --assert missing`

```
<home>/.vite-plus/bin/npm-global-prefix-cli: missing
```

## `vpt stat-file $VP_HOME/bins/npm-global-prefix-cli.json --assert missing`

```
<home>/.vite-plus/bins/npm-global-prefix-cli.json: missing
```
