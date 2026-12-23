# create_remote_node_declared_npm

## `vp env default 22.23.4`


## `vp env install 24.22.1`


## `vp env off npm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp create vp-test-node-range --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks -- my-app --npm`

runs only the generator on Node.js 24.22.1, because the npm of that version cannot install the project

```
● npm@latest installing...
● npm@10.9.9 installed
◇ Generating project…
● Using Node.js <version> because create-vp-test-node-range requires 24.22.1
  Your Vite+ global default stays 22.23.4
● Running: vp dlx -- create-vp-test-node-range@1.0.0 my-app --npm
create-vp-test-node-range: Created my-app with Node.js 24.
● Using Node.js <version> for the new project because it excludes the npm version of Node.js <version>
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

## `vpt grep-file my-app/package.json '"version": "10.9.9"'`

the project keeps the npm version of the template

```
my-app/package.json: found "\"version\": \"10.9.9\""
```
