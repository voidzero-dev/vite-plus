# command_hooks_recover_generated_husky

## `git init`


## `git config core.hooksPath .husky/_`


## `vpt write-file .husky/_/.gitignore *`


## `vpt write-file .husky/_/h '#'\!'/usr/bin/env sh
[ "$HUSKY" = "2" ] && set -x
n=$(basename "$0")
s=$(dirname "$(dirname "$0")")/$n

[ '\!' -f "$s" ] && exit 0

if [ -f "$HOME/.huskyrc" ]; then
	echo "husky - '\''~/.huskyrc'\'' is DEPRECATED, please move your code to ~/.config/husky/init.sh"
fi
i="${XDG_CONFIG_HOME:-$HOME/.config}/husky/init.sh"
[ -f "$i" ] && . "$i"

[ "${HUSKY-}" = "0" ] && exit 0

export PATH="node_modules/.bin:$PATH"
sh -e "$s" "$@"
c=$?

[ $c '\!'= 0 ] && echo "husky - $n script failed (code $c)"
[ $c = 127 ] && echo "husky - command not found in PATH=$PATH"
exit $c
'`


## `vpt write-file .husky/_/pre-commit '#'\!'/usr/bin/env sh
. "$(dirname "$0")/h"'`


## `vpt write-file .vite-hooks/pre-commit 'echo migrated-check-rejected >&2
exit 1
'`


## `vp config --no-agent`

replace a setup with only the unchanged files of Husky 9.1.7

```
```

## `git config --local core.hooksPath`

Vite+ hooks are active without an explicit override

```
.vite-hooks/_
```

## `git hook run pre-commit`

the migrated check runs

**Exit code:** 1

```
migrated-check-rejected
VITE+ - pre-commit script failed (code 1)
```

## `vpt list-dir .husky/_`

the old files are preserved

```
h
pre-commit
```
