# create_keep_existing_vite_config

## `vpt write-file js-repo/vite.config.js 'export default   { server: { port: 4000 } }
'`


## `cd js-repo && git init --quiet`


## `cd js-repo && git add -A`


## `cd js-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `cd js-repo && vp create @your-org:workspace --no-interactive --no-agent --no-editor --directory . --keep-existing --hooks`

the existing vite.config.js wins over the vite.config.ts of the template, so the hook setup is skipped

```
● Using package name: js-repo
▲ Skipped Git hooks setup to leave the existing vite.config.js unchanged
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt print-file js-repo/vite.config.js`

the existing config is unchanged

```
export default   { server: { port: 4000 } }
```

## `cd js-repo && git status --porcelain -- vite.config.js vite.config.ts .vite-hooks`

only the config of the template is new

```
?? vite.config.ts
```

## `vpt write-file mts-repo/vite.config.mts 'export default   { server: { port: 4000 } }
'`


## `cd mts-repo && git init --quiet`


## `cd mts-repo && git add -A`


## `cd mts-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `cd mts-repo && vp create @your-org:workspace --no-interactive --no-agent --no-editor --directory . --keep-existing --hooks`

the vite.config.ts of the template wins over the existing vite.config.mts, so the hooks are set up

```
● Using package name: mts-repo
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt print-file mts-repo/vite.config.ts`

the staged config goes into the config of the template

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  create: { defaultTemplate: "@your-org" },
  fmt: {},
  lint: {
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    options: { typeAware: true, typeCheck: true },
  },
  run: { cache: true },
});
```

## `cd mts-repo && git status --porcelain -- vite.config.mts vite.config.ts .vite-hooks`

the existing config is unchanged

```
?? .vite-hooks/
?? vite.config.ts
```
