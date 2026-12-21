# entrypoints

Each explicit vp, vpr, or vpx invocation reports its own version and command.

## `vp -C . exec node check-agent.cjs exec`

```
VITE+ - The Unified Toolchain for the Web

VP_USER_AGENT=vp/<version> command/exec
Node descendants preserve the marker.
```

## `vp run check-agent`

```
VITE+ - The Unified Toolchain for the Web

$ node check-agent.cjs run ⊘ cache disabled
VP_USER_AGENT=vp/<version> command/run
Node descendants preserve the marker.
```

## `vpr check-agent`

```
$ node check-agent.cjs run ⊘ cache disabled
VP_USER_AGENT=vp/<version> command/run
Node descendants preserve the marker.
```

## `vpx ./check-agent.cjs vpx`

```
VP_USER_AGENT=vp/<version> command/vpx
Node descendants preserve the marker.
```

## `vp dlx -s -p vp-test-echo -c 'node check-agent.cjs dlx pnpm'`

The package manager replaces its own user agent but preserves VP_USER_AGENT.

```
VP_USER_AGENT=vp/<version> command/dlx
Node descendants preserve the marker.
npm_config_user_agent identifies pnpm.
```

## `vpx -s -p vp-test-echo -c 'node check-agent.cjs vpx pnpm'`

```
VP_USER_AGENT=vp/<version> command/vpx
Node descendants preserve the marker.
npm_config_user_agent identifies pnpm.
```

## `vpt rm package.json`


## `vp dlx -s -p vp-test-echo -c 'node check-agent.cjs dlx pnpm'`

The marker also reaches dlx children outside a project.

```
VP_USER_AGENT=vp/<version> command/dlx
Node descendants preserve the marker.
npm_config_user_agent identifies pnpm.
```
