# command_node

## `vp node -v`

Shorthand: version resolved from package.json engines.node

```
<version>
```

## `vp node script.js`

Execute a local JS file (primary use case)

```
node version: <version>
script args: []
```

## `vp node script.js foo bar --flag`

Forward script args to the local file

```
node version: <version>
script args: ["foo","bar","--flag"]
```

## `vp node script.js --help`

Forward help to the script

```
node version: <version>
script args: ["--help"]
```

## `vp env exec --node 20.20.2 node script.js -h`

Forward short help after selecting Node.js

```
node version: <version>
script args: ["-h"]
```

## `vp help node`

Explicit help still describes the Vite+ command

```
VITE+ - The Unified Toolchain for the Web

Usage: vp env exec [OPTIONS] [COMMAND]...

Execute a command in a resolved or explicit environment

Arguments:
  [COMMAND]...  Command and arguments to run

Options:
  --node <NODE>                        Node.js version to use (e.g., "20.18.0", "lts", "^20.0.0"). If omitted and command is node/npm/npx or a global package binary, version is resolved automatically (same as shim behavior)
  --npm <NPM>                          npm version to use (alias for --package-manager npm@<version>)
  --package-manager <PACKAGE_MANAGER>  Package manager and version to use (for example, pnpm@10)
  -h, --help                           Print help (see a summary with '-h')

Examples:
  vp env exec --node lts node -v                     # Override Node.js
  vp env exec --package-manager pnpm@12 pnpm install # Override the package manager
  vp env exec node -v                                # Resolve the full environment

Documentation: https://viteplus.dev/guide/env
```

## `vp node -e 'console.log('\''Hello from vp node'\'')'`

Inline script via -e

```
Hello from vp node
```

## `vp env exec node -v`

Equivalence check: same output as shorthand

```
<version>
```
