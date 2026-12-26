# create_remote_node_release

## `vp env default 22.23.4`


## `VP_PACKAGE_MANAGER=pnpm@12.28.0 PNPM_CONFIG_MINIMUM_RELEASE_AGE=1440 pnpm_config_minimum_release_age=1440 vp create vp-test-node-release --no-interactive --no-agent --no-editor --no-git --no-hooks -- pnpm-app`

selects Node.js for the release that pnpm runs, not for the latest release

```
● pnpm@12.28.0 installing...
● pnpm@12.28.0 installed
◇ Generating project…
● Using Node.js <version> from your Vite+ global default
● Running: vp dlx -- create-vp-test-node-release@1.0.0 pnpm-app
 (100% downloaded)
↓

dependencies:
 create-vp-test-node-release 1.0.0
create-vp-test-node-release@1.0.0: Created pnpm-app with Node.js 22.

Done in <duration> using pnpm <version>
◆ ✔ Created vite.config.ts in pnpm-app/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded pnpm-app
• Node <version>  pnpm <version>
→ Next: cd pnpm-app && vp run
```

## `VP_PACKAGE_MANAGER=npm@11.11.0 NPM_CONFIG_BEFORE=2090-01-01 vp create vp-test-node-release --no-interactive --no-agent --no-editor --no-git --no-hooks -- npm-app`

selects Node.js for the release that npm runs

```
● npm@11.11.0 installing...
● npm@11.11.0 installed
◇ Generating project…
● Using Node.js <version> from your Vite+ global default
● Running: vp dlx -- create-vp-test-node-release@1.0.0 npm-app
create-vp-test-node-release@1.0.0: Created npm-app with Node.js 22.
◆ ✔ Created vite.config.ts in npm-app/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded npm-app
• Node <version>  npm <version>
→ Next: cd npm-app && vp run
```

## `VP_PACKAGE_MANAGER=yarn@4.18.1 YARN_NPM_MINIMAL_AGE_GATE=1440 vp create vp-test-node-release --no-interactive --no-agent --no-editor --no-git --no-hooks -- yarn-app`

selects Node.js for the release that Yarn runs

```
● yarn@4.18.1 installing...
● yarn@4.18.1 installed
◇ Generating project…
● Using Node.js <version> from your Vite+ global default
● Running: vp dlx -- create-vp-test-node-release@1.0.0 yarn-app
➤ YN0000: · Yarn <version>
➤ YN0000: ┌ Resolution step
➤ YN0085: │ + create-vp-test-node-release@npm:1.0.0
➤ YN0000: └ Completed
➤ YN0000: ┌ Fetch step
➤ YN0013: │ A package was added to the project (+ <size> KiB).
➤ YN0000: └ Completed
➤ YN0000: ┌ Link step
➤ YN0000: └ Completed
➤ YN0000: · Done in <duration>

create-vp-test-node-release@1.0.0: Created yarn-app with Node.js 22.
◆ ✔ Created vite.config.ts in yarn-app/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded yarn-app
• Node <version>  yarn <version>
→ Next: cd yarn-app && vp run
```
