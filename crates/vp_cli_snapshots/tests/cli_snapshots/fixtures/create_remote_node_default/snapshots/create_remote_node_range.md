# create_remote_node_range

## `vp env default 22.23.4`


## `vp env install 24.22.1`


## `vp create vp-test-node-range --no-interactive --no-agent --no-editor --no-git --no-hooks -- my-app`

runs the generator on Node.js 24.22.1 in place of the global default, and suggests that version for the project

```
● pnpm@10.18.0 installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Using Node.js <version> because create-vp-test-node-range requires 24.22.1
  Your Vite+ global default stays 22.23.4
● Running: vp dlx -- create-vp-test-node-range@1.0.0 my-app
create-vp-test-node-range: Created my-app with Node.js 24.
◆ ✔ Created vite.config.ts in my-app/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded my-app
• Node <version>  pnpm <version>
! The project declares no Node.js version, so Vite+ would run it on 22.23.4
→ Next: cd my-app && vp env pin 24.22.1 --target node-version && vp run
```

## `vpt write-file node_modules/preload-output/index.js 'console.log('\''preload output'\'');'`


## `NODE_OPTIONS=--require=preload-output vp create vp-test-node-range --no-interactive --no-agent --no-editor --no-git --no-hooks -- my-app-with-engines --engines`

suggests no version for a project that declares one, also when a preload writes to stdout

```
preload output
● pnpm@10.18.0 installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Using Node.js <version> because create-vp-test-node-range requires 24.22.1
  Your Vite+ global default stays 22.23.4
● Running: vp dlx -- create-vp-test-node-range@1.0.0 my-app-with-engines --engines
preload output
preload output
preload output
create-vp-test-node-range: Created my-app-with-engines with Node.js 24.
◆ ✔ Created vite.config.ts in my-app-with-engines/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded my-app-with-engines
• Node <version>  pnpm <version>
→ Next: cd my-app-with-engines && vp run
```

## `VP_NODE_VERSION=22.23.4 vp create vp-test-node-range --no-interactive --no-agent --no-editor --no-git --no-hooks -- my-app-with-session`

keeps the version that the session selects

```
● pnpm@10.18.0 installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-node-range my-app-with-session
.../create-vp-test-node-range            |  WARN  Unsupported engine: wanted: {"node":"24.22.1"} (current: {"node":"<version>","pnpm":"10.18.0"})
create-vp-test-node-range: Created my-app-with-session with Node.js 22.
◆ ✔ Created vite.config.ts in my-app-with-session/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded my-app-with-session
• Node <version>  pnpm <version>
→ Next: cd my-app-with-session && vp run
```
