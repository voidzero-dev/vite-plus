# global_install_tip

## `npm install -g testnpm2`

No tip without a terminal.

```

added 1 package in <duration>
```

## `npm install -g testnpm2`

The tip follows a successful install in a terminal.

```

changed 1 package in <duration>
note: To keep a CLI working across Node.js versions, try `vp install -g <package>` next time.
```

## `npm install -g testnpm2 --silent`

No tip with --silent.

```
```

## `npm_config_loglevel=silent npm install -g testnpm2`

No tip if npm's config sets the silent log level.

```
```

## `npm_config_loglevel=silent npm install -g testnpm2 --loglevel=notice`

The option overrides the config.

```

changed 1 package in <duration>
note: To keep a CLI working across Node.js versions, try `vp install -g <package>` next time.
```

## `npm install --location=global testnpm2 --dry-run=true`

No tip after a dry run.

```
change testnpm2 1.0.1 => 1.0.1

changed 1 package in <duration>
```

## `CI=true npm install -g testnpm2`

No tip in CI.

```

changed 1 package in <duration>
```

## `PNPM_HOME=${workspace}/pnpm-home PATH=${workspace}/pnpm-home/bin${PATH_SEPARATOR}${PATH} pnpm add -g testnpm2`

The shim waits for pnpm and then prints the tip.

```

global:
 testnpm2 1.0.1

Done in <duration> using pnpm <version>
note: To keep a CLI working across Node.js versions, try `vp install -g <package>` next time.
```

## `bun add -g testnpm2`

The same with Bun.

```
bun add <version> (<hash>)

installed testnpm2@1.0.1

1 package installed [<duration>]
note: To keep a CLI working across Node.js versions, try `vp install -g <package>` next time.
```

## `bun add -g ./missing`

No tip after a failed install, and the exit code of Bun stays.

**Exit code:** 1

```
bun add <version> (<hash>)
error: Could not find package.json for "file:./missing" dependency "./missing"
error: ./missing failed to resolve
```
