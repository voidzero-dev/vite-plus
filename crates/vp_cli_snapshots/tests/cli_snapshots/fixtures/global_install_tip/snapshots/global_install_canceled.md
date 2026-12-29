# global_install_canceled

A signal to the shim ends the install, also when only the shim receives it. The tool gets the signal once: npm rolls the install back after the first one, and a second one kills it.

## `node cancel-install.mjs npm SIGINT:shim SIGINT:group SIGTERM:group`

```
SIGINT to the shim: exit code 1, not installed
SIGINT to the group: exit code 1, not installed
SIGTERM to the group: exit code 1, not installed
```

## `node cancel-install.mjs pnpm SIGINT:shim SIGINT:group SIGTERM:shim`

```
SIGINT to the shim: SIGINT, not installed
SIGINT to the group: SIGINT, not installed
SIGTERM to the shim: SIGTERM, not installed
```

## `node cancel-install.mjs bun SIGINT:shim SIGINT:group SIGTERM:shim`

```
SIGINT to the shim: SIGINT, not installed
SIGINT to the group: SIGINT, not installed
SIGTERM to the shim: SIGTERM, not installed
```
