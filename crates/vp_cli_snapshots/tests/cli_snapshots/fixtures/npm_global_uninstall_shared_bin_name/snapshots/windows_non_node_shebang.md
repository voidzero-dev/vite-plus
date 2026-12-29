# windows_non_node_shebang

## `npm install -g --ignore-scripts ./pkg-a`

```

added 1 package in <duration>
Linked 'npm-global-shared-cli' to <home>/.vite-plus/bin/npm-global-shared-cli.cmd
```

## `npm install -g --ignore-scripts --force ./pkg-b`

```

added 1 package in <duration>
npm warn using --force Recommended protections disabled.
Linked 'npm-global-shared-cli' to <home>/.vite-plus/bin/npm-global-shared-cli.cmd
```

## `npm uninstall -g --ignore-scripts npm-global-shared-pkg-a`

```

removed 1 package in <duration>
Linked 'npm-global-shared-cli' to <home>/.vite-plus/bin/npm-global-shared-cli.cmd
```

## `vpt print-file $VP_HOME/bin/npm-global-shared-cli`

```
#!/bin/sh
exec '<npm-prefix>/node_modules/npm-global-shared-pkg-b/./cli.js' "$@"
```

## `git -c 'alias.shared='\!'bash npm-global-shared-cli' shared 'two words'`

```
pkg-b via sh: <two words>
```
