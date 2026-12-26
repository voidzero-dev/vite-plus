# create_remote_node_default

## `vp env default 22.23.4`


## `vp create vp-test-node-version --no-interactive --no-agent --no-editor --no-git --no-hooks`

names the global default that selects Node.js, and suggests the latest LTS when the generator fails

**Exit code:** 1

```
● pnpm@10.18.0 installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Using Node.js <version> from your Vite+ global default
● Running: vp dlx -- create-vp-test-node-version
create-vp-test-node-version: Node.js 24 or newer is required. Found Node.js <version>.
● vp create used Node.js <version> from your Vite+ global default.
  • If the template needs a newer version, run vp env default lts to change that default
  • Run vp env current to see which version Vite+ uses and why
```

## `VP_NODE_VERSION=24.22.1 vp create vp-test-node-version --no-interactive --no-agent --no-editor --no-git --no-hooks`

does not name the default when the session selects Node.js

```
● pnpm@10.18.0 installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-node-version
create-vp-test-node-version: This Node.js version is supported.
```
