# create_keep_existing_files

## `cd my-app && git init --quiet`


## `cd my-app && git add -A`


## `cd my-app && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing project'`


## `cd my-app && vp create vite:application --no-interactive --no-agent --no-editor --directory .`

a non-empty directory is refused by default

**Exit code:** 1

```
● Using package name: my-app
● Pass --keep-existing to scaffold without replacing existing files, or use --directory to specify a different location
Target directory "<workspace>/my-app" is not empty
```

## `cd my-app && vp create vite:application --no-interactive --no-agent --no-editor --directory . --keep-existing`

--keep-existing scaffolds around the existing files

```
● Using package name: my-app
● Skipped Git hooks setup in the existing repository. Pass --hooks to set them up
● Kept existing files instead of the template versions: public/favicon.svg
● Added 18 template patterns to .gitignore
◇ Scaffolded . with Vite application
• Node <version>  pnpm <version>
→ Next: vp run
```

## `cd my-app && git status --porcelain -- README.md pyproject.toml src/legacy.ts public/favicon.svg .gitignore`

only .gitignore changed among the existing files

```
 M .gitignore
```

## `vpt print-file my-app/src/legacy.ts`

existing sources are neither rewritten nor formatted

```
import { describe } from 'vitest'
export const legacy   =  describe
```

## `vpt print-file my-app/README.md`

the existing README is not formatted

```
#   Mine

*  kept as written
```

## `vpt grep-file my-app/.gitignore node_modules`

the template patterns are appended to the existing .gitignore

```
my-app/.gitignore: found "node_modules"
```

## `vpt grep-file my-app/index.html <title>my-app</title>`

the template takes the directory name

```
my-app/index.html: found "<title>my-app</title>"
```

## `vpt stat-file my-app/vite.config.ts --assert file`

the template is set up for Vite+

```
my-app/vite.config.ts: file
```

## `vpt write-file os-files/.DS_Store `


## `cd os-files && vp create vite:application --no-interactive --no-agent --no-editor --directory .`

operating system metadata files do not block a scaffold

```
● Using package name: os-files
◇ Scaffolded . with Vite application
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt stat-file os-files/package.json --assert file`

the template is scaffolded next to .DS_Store

```
os-files/package.json: file
```

## `cd has-package && vp create vite:application --no-interactive --directory . --keep-existing`

an existing JavaScript project is pointed to vp migrate

**Exit code:** 1

```
● Using package name: has-package
● Target directory "<workspace>/has-package" already has package.json. Run vp migrate there to add Vite+ to an existing project
The --keep-existing option cannot scaffold into an existing project
```

## `vpt write-file editor-app/.gitignore '.vscode/
.env.*
'`


## `vpt write-file editor-app/config/.env.example 'existing
'`


## `vpt write-file editor-app/config/.vscode/private.json '{}
'`


## `vpt write-file editor-app/.vscode/settings.json '{ "editor.fontSize": 18 }
'`


## `cd editor-app && git init --quiet`


## `cd editor-app && git add -A`


## `cd editor-app && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing project'`


## `cd editor-app && vp create vite:application --no-interactive --no-agent --editor vscode --directory . --keep-existing`

VS Code setup runs around the existing editor settings

```
● Using package name: editor-app
● Skipped Git hooks setup in the existing repository. Pass --hooks to set them up
● Kept existing files instead of the template versions: .vscode/settings.json
● Added 20 template patterns to .gitignore
◇ Scaffolded . with Vite application
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt print-file editor-app/.vscode/settings.json`

the existing VS Code settings are unchanged

```
{ "editor.fontSize": 18 }
```

## `cd editor-app && git check-ignore .vscode/settings.json config/.env.example config/.vscode/private.json`

existing settings and nested files stay ignored

```
.vscode/settings.json
config/.env.example
config/.vscode/private.json
```

## `vpt stat-file editor-app/.vscode/extensions.json --assert file`

the missing extensions.json is created

```
editor-app/.vscode/extensions.json: file
```

## `cd editor-app && git status --porcelain --untracked-files=all -- .vscode`

Git can stage the new extensions.json but not the existing settings

```
?? .vscode/extensions.json
```
