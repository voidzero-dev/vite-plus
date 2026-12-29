# global_install_canceled

Nothing is installed after a signal: a shim replaces itself with the tool unless a user typed the command in a shell.

## `node cancel-install.mjs pnpm`

```
SIGINT from a program: not installed
SIGTERM from a program: not installed
kill of a background job: not installed
Ctrl+C in a shell: not installed
```

## `node cancel-install.mjs bun`

```
SIGINT from a program: not installed
SIGTERM from a program: not installed
kill of a background job: not installed
Ctrl+C in a shell: not installed
```
