# create_remote_node_system_first

## `vp env default 22.23.4`


## `vp env install 24.22.1`


## `vp env off`


## `vpt rm system-bin/node`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin vp create vp-test-node-range --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks -- my-app --engines`

installs the project on the Node.js version that it declares

```
● npm@latest installing...
● npm@10.9.9 installed
◇ Generating project…
● Using Node.js <version> because create-vp-test-node-range requires 24.22.1
  Your Vite+ global default stays 22.23.4
● Running: vp dlx -- create-vp-test-node-range@1.0.0 my-app --engines
create-vp-test-node-range: Created my-app with Node.js 24.
◆ ✔ Created vite.config.ts in my-app/vite.config.ts
● Installing dependencies...
● Dependencies installed
● Formatting code...
● Code formatted
◇ Scaffolded my-app
• Node <version>  npm <version>
✓ Dependencies installed in <duration>
→ Next: cd my-app && vp run
```

## `vpt grep-file my-app/package.json 11.19.1`

the project declares the npm version of that Node.js version

```
my-app/package.json: found "11.19.1"
```

## `cd my-app && PATH=${VP_HOME}/bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin vp install --silent`

a later install accepts that version

```
```

## `VP_PACKAGE_MANAGER=pnpm@10.18.0 VP_SKIP_INSTALL=1 PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin vp create vp-test-node-range --no-interactive --no-agent --no-editor --no-git --no-hooks -- pnpm-app --show-npm`

a system npm without a system Node.js also runs on the selected version

```
● pnpm@10.18.0 installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Using Node.js <version> because create-vp-test-node-range requires 24.22.1
  Your Vite+ global default stays 22.23.4
● Running: vp dlx -- create-vp-test-node-range@1.0.0 pnpm-app --show-npm
create-vp-test-node-range: Created pnpm-app with Node.js 24.
create-vp-test-node-range: Its child processes use npm 10.
◆ ✔ Created vite.config.ts in pnpm-app/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded pnpm-app
• Node <version>  pnpm <version>
! The project declares no Node.js version, so Vite+ would run it on 22.23.4
→ Next: cd pnpm-app && vp env pin 24.22.1 --target node-version && vp run
```
