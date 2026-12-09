# create_package_name_dot

Entering "." as the package name scaffolds into the current directory and names the package after it.

## `vpt mkdir -p my-app`


## `cd my-app && vp create vite:library --interactive --no-agent --no-editor --no-git --no-hooks --package-manager pnpm`

**→ expect-milestone:** `text:text:`

```
VITE+ - The Unified Toolchain for the Web

› Package name (or "." for the current directory):
  vite-plus-library
```

**← write:** `.`

**→ expect-milestone:** `text:text:.`

```
VITE+ - The Unified Toolchain for the Web

› Package name (or "." for the current directory):
  .█
```

**← write-key:** `enter`

```
VITE+ - The Unified Toolchain for the Web

◇ Package name (or "." for the current directory):
  .

● Using package name: my-app
◇ Scaffolded . with TypeScript library
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt stat-file my-app/my-app --assert-not dir`

no subdirectory is created

```
my-app/my-app: missing
```

## `vpt grep-file my-app/package.json '"name": "my-app"'`

the package is named after the current directory

```
my-app/package.json: found "\"name\": \"my-app\""
```
