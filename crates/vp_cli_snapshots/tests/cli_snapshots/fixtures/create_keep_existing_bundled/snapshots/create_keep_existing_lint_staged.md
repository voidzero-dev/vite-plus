# create_keep_existing_lint_staged

## `vpt write-file json-repo/.lintstagedrc.json '{ "*.py":   "ruff check" }
'`


## `cd json-repo && git init --quiet`


## `cd json-repo && git add -A`


## `cd json-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `cd json-repo && vp create @your-org:workspace --no-interactive --no-agent --no-editor --directory . --keep-existing --hooks`

the hook setup is skipped, because it would delete the existing .lintstagedrc.json

```
● Using package name: json-repo
▲ Skipped Git hooks setup to leave the existing .lintstagedrc.json unchanged
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt print-file json-repo/.lintstagedrc.json`

the existing config is unchanged

```
{ "*.py":   "ruff check" }
```

## `cd json-repo && git status --porcelain -- .lintstagedrc.json vite.config.ts .vite-hooks`

only the Vite config of the template is new

```
?? vite.config.ts
```

## `vpt write-file rc-repo/.lintstagedrc '{ "*.py":   "ruff check" }
'`


## `cd rc-repo && git init --quiet`


## `cd rc-repo && git add -A`


## `cd rc-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `cd rc-repo && vp create @your-org:workspace --no-interactive --no-agent --no-editor --directory . --keep-existing --hooks`

an existing .lintstagedrc with JSON content gets the same protection

```
● Using package name: rc-repo
▲ Skipped Git hooks setup to leave the existing .lintstagedrc unchanged
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt print-file rc-repo/.lintstagedrc`

the existing config is unchanged

```
{ "*.py":   "ruff check" }
```

## `cd rc-repo && git status --porcelain -- .lintstagedrc vite.config.ts .vite-hooks`

only the Vite config of the template is new

```
?? vite.config.ts
```

## `vpt write-file template-repo/main.py 'print()
'`


## `cd template-repo && git init --quiet`


## `cd template-repo && git add -A`


## `cd template-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `cd template-repo && vp create @your-org:lint-staged --no-interactive --no-agent --no-editor --directory . --keep-existing --hooks`

the lint-staged config of the template still migrates

```
● Using package name: template-repo
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt print-file template-repo/vite.config.ts`

the rules of the template are in its Vite config

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*.ts": "vp lint --fix",
  },
  fmt: {},
  lint: {
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    options: { typeAware: true, typeCheck: true },
  },
});
```

## `cd template-repo && git status --porcelain -- .lintstagedrc.json vite.config.ts .vite-hooks`

the hooks are set up and the lint-staged config is gone

```
?? .vite-hooks/
?? vite.config.ts
```
