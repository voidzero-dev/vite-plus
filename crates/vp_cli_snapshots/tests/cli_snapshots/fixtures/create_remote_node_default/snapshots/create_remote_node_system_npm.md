# create_remote_node_system_npm

## `vp env default 22.23.4`


## `vp env install 24.22.1`


## `vp env off npm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin node -e 'process.exitCode = child_process.spawnSync('\''vp'\'', process.argv.slice(1), { stdio: '\''inherit'\'' }).status' create vp-test-node-range --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks -- my-app`

runs the generator on the selected Node.js version, and installs the project with the npm of the system

```
● npm@latest installing...
● npm@10.9.9 installed
◇ Generating project…
● Using Node.js <version> because create-vp-test-node-range requires 24.22.1
  Your Vite+ global default stays 22.23.4
● Running: vp dlx -- create-vp-test-node-range@1.0.0 my-app
create-vp-test-node-range: Created my-app with Node.js 24.
◆ ✔ Created vite.config.ts in my-app/vite.config.ts
● Installing dependencies...
● Dependencies installed
● Formatting code...
● Code formatted
◇ Scaffolded my-app
• Node <version>  npm <version>
✓ Dependencies installed in <duration>
! The project declares no Node.js version, so Vite+ would run it on 22.23.4
→ Next: cd my-app && vp env pin 24.22.1 --target node-version && vp run
```

## `vpt grep-file my-app/package.json 10.9.9`

the project declares that npm version

```
my-app/package.json: found "10.9.9"
```
