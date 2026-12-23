# create_remote_node_missing

## `vp env default 22.23.4`


## `vp create vp-test-node-missing --no-interactive --no-agent --no-editor --no-git --no-hooks -- my-app`

npm selects the release that supports the global default

```
● npm@11.11.0 installing...
● npm@11.11.0 installed
◇ Generating project…
● Using Node.js <version> from your Vite+ global default
● Running: vp dlx -- create-vp-test-node-missing my-app
create-vp-test-node-missing@1.0.0: Created my-app with Node.js 22.
◆ ✔ Created vite.config.ts in my-app/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded my-app
• Node <version>  npm <version>
→ Next: cd my-app && vp run
```
