# create_package_name_dot

Entering "." creates the project in the current directory and uses its name.

## `vpt mkdir -p my-app`


## `cd my-app && vp create @your-org:demo --interactive --no-agent --no-editor --no-git --no-hooks --package-manager pnpm`

**→ expect-milestone:** `text:text:`

```
VITE+ - The Unified Toolchain for the Web

› Package name (or "." for the current directory):
  vite-plus-demo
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
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt grep-file my-app/package.json '"name": "my-app"'`

```
my-app/package.json: found "\"name\": \"my-app\""
```

## `vpt stat-file my-app/my-app --assert missing`

```
my-app/my-app: missing
```
