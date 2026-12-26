# create_keep_existing_vite_config

## `vpt write-file js-repo/vite.config.js 'export default   { server: { port: 4000 } }
'`


## `cd js-repo && git init --quiet`


## `cd js-repo && git add -A`


## `cd js-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `cd js-repo && vp create @your-org:workspace --no-interactive --no-agent --no-editor --directory . --keep-existing --hooks`

the existing vite.config.js stays in use, the config of the template gets another name, and the hook setup is skipped

```
● Using package name: js-repo
▲ Kept your vite.config.js. The template's Vite config is saved as vite.config.template.ts, which Vite does not load. Copy the settings that you need, then delete it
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

## `cd js-repo && git status --porcelain -- vite.config* .vite-hooks`

only the renamed config of the template is new

```
?? vite.config.template.ts
```

## `vpt write-file mts-repo/vite.config.mts 'export default   { server: { port: 4000 } }
'`


## `cd mts-repo && git init --quiet`


## `cd mts-repo && git add -A`


## `cd mts-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `cd mts-repo && vp create @your-org:workspace --no-interactive --no-agent --no-editor --directory . --keep-existing --hooks`

the existing vite.config.mts stays in use too

```
● Using package name: mts-repo
▲ Kept your vite.config.mts. The template's Vite config is saved as vite.config.template.ts, which Vite does not load. Copy the settings that you need, then delete it
▲ Skipped Git hooks setup to leave the existing vite.config.mts unchanged
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt print-file mts-repo/vite.config.mts`

the existing config is unchanged

```
export default   { server: { port: 4000 } }
```

## `vpt print-file mts-repo/vite.config.template.ts`

the settings of the template are available for a manual merge

```
import { defineConfig } from "vite-plus";

export default defineConfig({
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

## `cd mts-repo && git status --porcelain -- vite.config* .vite-hooks`

only the renamed config of the template is new

```
?? vite.config.template.ts
```
