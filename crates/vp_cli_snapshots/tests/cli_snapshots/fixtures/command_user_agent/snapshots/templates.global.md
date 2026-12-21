# templates

## `vp create vp-test-agent --no-interactive`

The remote initializer sees command/create through the internal dlx invocation.

```
● pnpm@11.20.0 installing...
● pnpm@11.20.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-agent
VP_USER_AGENT=vp/<version> command/create
```

## `vp run nested-dlx`

The same initializer sees only the version when the script runs vp dlx.

```
VITE+ - The Unified Toolchain for the Web

$ vp dlx -s create-vp-test-agent ⊘ cache disabled
VP_USER_AGENT=vp/<version>
```
