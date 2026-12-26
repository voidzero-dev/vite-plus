# command_fmt_help

## `vp fmt -h`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp fmt [PATH]... [OPTIONS]

Format code. Configure under `fmt` in `vite.config.ts`.
Options are forwarded to Oxfmt.

Available positional items:
  [PATH]...  Single file, path or list of paths. Glob patterns are also supported. (Be sure to quote them, otherwise your shell may expand them before passing.) Exclude patterns with `!` prefix like `'!**/fixtures/*.js'` are also supported. If not provided, current working directory is used.

Mode Options:
  --stdin-filepath=PATH  Specify the file name to use to infer which parser to use
  --migrate=prettier     Migrate Prettier config into `fmt` in `vite.config.ts`

Output Options:
  --write           Format and write files in place (default)
  --check           Check if files are formatted, also show statistics
  --list-different  List files that would be changed

Ignore Options:
  --ignore-path=PATH   Path to ignore file(s). Can be specified multiple times. If not specified, `.prettierignore` in the current directory is used.
  --with-node-modules  Format code in node_modules directory (skipped by default)
  --no-ignore          Disable ignore sources; without a value, disables `all`. Takes an optional comma-separated list of kinds attached with `=`, e.g. `--no-ignore=vcs,config`:
                        * `vcs` - `.gitignore` files and `.git/info/exclude`
                        * `cli` - `.prettierignore` files, `--ignore-path` flags and `!` prefixed exclude paths (those are ignored even when passed)
                        * `config` - `ignorePatterns` in config files
                        * `all` - all of the above

Runtime Options:
  --no-error-on-unmatched-pattern  Do not exit with error when pattern is unmatched
  --threads=INT                    Number of threads to use. Set to 1 for using only 1 CPU core.

Available options:
  -h, --help  Prints help information

Examples:
  vp fmt
  vp fmt src --check
  vp fmt . --write

Documentation: https://viteplus.dev/guide/fmt
```

## `vp fmt --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp fmt [PATH]... [OPTIONS]

Format code. Configure under `fmt` in `vite.config.ts`.
Options are forwarded to Oxfmt.

Available positional items:
  [PATH]...  Single file, path or list of paths. Glob patterns are also supported. (Be sure to quote them, otherwise your shell may expand them before passing.) Exclude patterns with `!` prefix like `'!**/fixtures/*.js'` are also supported. If not provided, current working directory is used.

Mode Options:
  --stdin-filepath=PATH  Specify the file name to use to infer which parser to use
  --migrate=prettier     Migrate Prettier config into `fmt` in `vite.config.ts`

Output Options:
  --write           Format and write files in place (default)
  --check           Check if files are formatted, also show statistics
  --list-different  List files that would be changed

Ignore Options:
  --ignore-path=PATH   Path to ignore file(s). Can be specified multiple times. If not specified, `.prettierignore` in the current directory is used.
  --with-node-modules  Format code in node_modules directory (skipped by default)
  --no-ignore          Disable ignore sources; without a value, disables `all`. Takes an optional comma-separated list of kinds attached with `=`, e.g. `--no-ignore=vcs,config`:
                        * `vcs` - `.gitignore` files and `.git/info/exclude`
                        * `cli` - `.prettierignore` files, `--ignore-path` flags and `!` prefixed exclude paths (those are ignored even when passed)
                        * `config` - `ignorePatterns` in config files
                        * `all` - all of the above

Runtime Options:
  --no-error-on-unmatched-pattern  Do not exit with error when pattern is unmatched
  --threads=INT                    Number of threads to use. Set to 1 for using only 1 CPU core.

Available options:
  -h, --help  Prints help information

Examples:
  vp fmt
  vp fmt src --check
  vp fmt . --write

Documentation: https://viteplus.dev/guide/fmt
```

## `vp help fmt`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp fmt [PATH]... [OPTIONS]

Format code. Configure under `fmt` in `vite.config.ts`.
Options are forwarded to Oxfmt.

Available positional items:
  [PATH]...  Single file, path or list of paths. Glob patterns are also supported. (Be sure to quote them, otherwise your shell may expand them before passing.) Exclude patterns with `!` prefix like `'!**/fixtures/*.js'` are also supported. If not provided, current working directory is used.

Mode Options:
  --stdin-filepath=PATH  Specify the file name to use to infer which parser to use
  --migrate=prettier     Migrate Prettier config into `fmt` in `vite.config.ts`

Output Options:
  --write           Format and write files in place (default)
  --check           Check if files are formatted, also show statistics
  --list-different  List files that would be changed

Ignore Options:
  --ignore-path=PATH   Path to ignore file(s). Can be specified multiple times. If not specified, `.prettierignore` in the current directory is used.
  --with-node-modules  Format code in node_modules directory (skipped by default)
  --no-ignore          Disable ignore sources; without a value, disables `all`. Takes an optional comma-separated list of kinds attached with `=`, e.g. `--no-ignore=vcs,config`:
                        * `vcs` - `.gitignore` files and `.git/info/exclude`
                        * `cli` - `.prettierignore` files, `--ignore-path` flags and `!` prefixed exclude paths (those are ignored even when passed)
                        * `config` - `ignorePatterns` in config files
                        * `all` - all of the above

Runtime Options:
  --no-error-on-unmatched-pattern  Do not exit with error when pattern is unmatched
  --threads=INT                    Number of threads to use. Set to 1 for using only 1 CPU core.

Available options:
  -h, --help  Prints help information

Examples:
  vp fmt
  vp fmt src --check
  vp fmt . --write

Documentation: https://viteplus.dev/guide/fmt
```

## `vp format --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp fmt [PATH]... [OPTIONS]

Format code. Configure under `fmt` in `vite.config.ts`.
Options are forwarded to Oxfmt.

Available positional items:
  [PATH]...  Single file, path or list of paths. Glob patterns are also supported. (Be sure to quote them, otherwise your shell may expand them before passing.) Exclude patterns with `!` prefix like `'!**/fixtures/*.js'` are also supported. If not provided, current working directory is used.

Mode Options:
  --stdin-filepath=PATH  Specify the file name to use to infer which parser to use
  --migrate=prettier     Migrate Prettier config into `fmt` in `vite.config.ts`

Output Options:
  --write           Format and write files in place (default)
  --check           Check if files are formatted, also show statistics
  --list-different  List files that would be changed

Ignore Options:
  --ignore-path=PATH   Path to ignore file(s). Can be specified multiple times. If not specified, `.prettierignore` in the current directory is used.
  --with-node-modules  Format code in node_modules directory (skipped by default)
  --no-ignore          Disable ignore sources; without a value, disables `all`. Takes an optional comma-separated list of kinds attached with `=`, e.g. `--no-ignore=vcs,config`:
                        * `vcs` - `.gitignore` files and `.git/info/exclude`
                        * `cli` - `.prettierignore` files, `--ignore-path` flags and `!` prefixed exclude paths (those are ignored even when passed)
                        * `config` - `ignorePatterns` in config files
                        * `all` - all of the above

Runtime Options:
  --no-error-on-unmatched-pattern  Do not exit with error when pattern is unmatched
  --threads=INT                    Number of threads to use. Set to 1 for using only 1 CPU core.

Available options:
  -h, --help  Prints help information

Examples:
  vp fmt
  vp fmt src --check
  vp fmt . --write

Documentation: https://viteplus.dev/guide/fmt
```
