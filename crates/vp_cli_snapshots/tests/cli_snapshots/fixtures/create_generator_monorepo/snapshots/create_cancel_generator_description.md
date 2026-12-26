# create_cancel_generator_description

## `vp create vite:generator --directory tools/my-generator --no-agent --no-editor`

**→ expect-milestone:** `text:text:`

```
VITE+ - The Unified Toolchain for the Web

› Description:
  Generate new components for our monorepo
```

**← write-key:** `ctrl-c`

```
VITE+ - The Unified Toolchain for the Web

■ Description:
  Generate new components for our monorepo

Operation cancelled
```

## `vpt stat-file tools/my-generator --assert missing`

```
tools/my-generator: missing
```
