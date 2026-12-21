# tool_shims

Ordinary tool shims do not create a user agent and do not erase an inherited one.

## `node check-agent.cjs unset`

```
VP_USER_AGENT=(unset)
Node descendants preserve the marker.
```

## `vp node check-agent.cjs env`

The vp node shortcut runs vp env exec node.

```
VP_USER_AGENT=vp/<version> command/env
Node descendants preserve the marker.
```

## `VP_SHIM_WRAPPER=1 VP_USER_AGENT=vp/0.0.0-parent command/create vp env exec node -- check-agent.cjs 'vp/0.0.0-parent command/create'`

A Windows node wrapper keeps the caller's user agent.

```
VP_USER_AGENT=vp/<version> command/create
Node descendants preserve the marker.
```

## `pnpm --package vp-test-echo dlx --silent -c 'node check-agent.cjs unset pnpm'`

```
VP_USER_AGENT=(unset)
Node descendants preserve the marker.
npm_config_user_agent identifies pnpm.
```

## `npm exec --yes --package vp-test-echo -- node check-agent.cjs unset npm`

```
VP_USER_AGENT=(unset)
Node descendants preserve the marker.
npm_config_user_agent identifies npm.
```

## `npx --yes --package vp-test-echo node check-agent.cjs unset npm`

```
VP_USER_AGENT=(unset)
Node descendants preserve the marker.
npm_config_user_agent identifies npm.
```

## `VP_USER_AGENT=vp/0.0.0-parent command/create node check-agent.cjs 'vp/0.0.0-parent command/create'`

```
VP_USER_AGENT=vp/<version> command/create
Node descendants preserve the marker.
```

## `VP_USER_AGENT=vp/0.0.0-parent pnpm --package vp-test-echo dlx --silent -c 'node check-agent.cjs vp/0.0.0-parent pnpm'`

```
VP_USER_AGENT=vp/<version>
Node descendants preserve the marker.
npm_config_user_agent identifies pnpm.
```

## `VP_USER_AGENT=vp/0.0.0-parent npx --yes --package vp-test-echo node check-agent.cjs vp/0.0.0-parent npm`

```
VP_USER_AGENT=vp/<version>
Node descendants preserve the marker.
npm_config_user_agent identifies npm.
```

## `VP_SHIM_TOOL=node vp check-agent.cjs unset`

Windows trampoline-style shim dispatch must also leave the marker unset.

```
VP_USER_AGENT=(unset)
Node descendants preserve the marker.
```

## `VP_SHIM_TOOL=vpr vp check-agent`

```
$ node check-agent.cjs run ⊘ cache disabled
VP_USER_AGENT=vp/<version> command/run
Node descendants preserve the marker.
```

## `VP_SHIM_TOOL=vpx vp ./check-agent.cjs vpx`

```
VP_USER_AGENT=vp/<version> command/vpx
Node descendants preserve the marker.
```

## `vp dlxx -s create-vp-test-agent`

After an interactive correction the child sees the accepted command.

**→ expect-milestone:** `text:suggested-command:ready`

```
VITE+ - The Unified Toolchain for the Web

error: Command 'dlxx' not found

Do you want to run `vp dlx`? (y/N):
```

**← write-line:** `y`

```
VITE+ - The Unified Toolchain for the Web

error: Command 'dlxx' not found

Do you want to run `vp dlx`? (y/N): y
VP_USER_AGENT=vp/<version> command/dlx
```
