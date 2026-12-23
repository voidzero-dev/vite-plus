# create_remote_node_system_npm_install

## `vp env default 22.23.4`


## `vp env install 24.22.1`


## `vp env off npm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp create vp-test-node-range --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks -- my-app`

a shell starts `vp create` directly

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

the project declares the version of the system npm

```
my-app/package.json: found "10.9.9"
```

## `cd my-app && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp install --silent`

a later install accepts that version

```
```

## `cd my-app && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env pin 24.22.1 --target node-version`

the summary suggests this pin

```
VITE+ - The Unified Toolchain for the Web

✓ Pinned Node.js version to 24.22.1
  Created .node-version in <workspace>/my-app
✓ Node.js <version> installed
```

## `cd my-app && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp install --silent`

the system npm also installs the project after the pin

```
```

## `VP_PACKAGE_MANAGER=pnpm@10.18.0 VP_SKIP_INSTALL=1 PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp create vp-test-node-range --no-interactive --no-agent --no-editor --no-git --no-hooks -- pnpm-app --show-npm`

the generator of a pnpm project also gets the system npm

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
