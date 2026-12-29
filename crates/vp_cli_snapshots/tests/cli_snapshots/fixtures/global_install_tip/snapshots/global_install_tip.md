# global_install_tip

## `npm install -g testnpm2`

No tip without a terminal.

```

added 1 package in <duration>
```

## `npm install -g testnpm2`

The tip comes before the install in a terminal.

```
note: You can also use `vp install -g <package>` to keep CLIs working across Node.js versions.

changed 1 package in <duration>
```

## `npm install -g testnpm2 --silent`

No tip with --silent.

```
```

## `npm install --location=global testnpm2 --dry-run=true`

No tip for a dry run.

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

The same with pnpm.

```
note: You can also use `vp install -g <package>` to keep CLIs working across Node.js versions.

global:
 testnpm2 1.0.1

Done in <duration> using pnpm <version>
```

## `bun add -g testnpm2`

The same with Bun.

```
note: You can also use `vp install -g <package>` to keep CLIs working across Node.js versions.
bun add <version> (<hash>)

installed testnpm2@1.0.1

1 package installed [<duration>]
```

## `bun add -g ./missing`

The tip also fits an install that fails.

**Exit code:** 1

```
note: You can also use `vp install -g <package>` to keep CLIs working across Node.js versions.
bun add <version> (<hash>)
error: Could not find package.json for "file:./missing" dependency "./missing"
error: ./missing failed to resolve
```
