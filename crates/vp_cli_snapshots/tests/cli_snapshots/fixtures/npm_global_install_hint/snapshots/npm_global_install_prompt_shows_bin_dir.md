# npm_global_install_prompt_shows_bin_dir

## `npm install -g ./npm-global-hint-pkg`

**→ expect-milestone:** `confirm:npm-link:ready`

```

added 1 package in <duration>
'npm-global-hint-cli' is not available on your PATH.
Create a link in <home>/.vite-plus/bin to make it available? [Y/n]
```

**← write-line:** `n`

```

added 1 package in <duration>
'npm-global-hint-cli' is not available on your PATH.
Create a link in <home>/.vite-plus/bin to make it available? [Y/n] n
```

## `vpt stat-file $VP_HOME/bin/npm-global-hint-cli --assert missing`

```
<home>/.vite-plus/bin/npm-global-hint-cli: missing
```

## `npm uninstall -g npm-global-hint-pkg`

```

removed 1 package in <duration>
```
