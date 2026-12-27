# node_preflight_interactive

Prompt on an unsupported runtime.

## `vpt write-file .node-version '20.20.2
'`


## `vp migrate --no-hooks --no-editor`

Escape cancels the migration before it changes a file

**→ expect-milestone:** `multiselect:multiselect:0:1`

```
VITE+ - The Unified Toolchain for the Web

› Which coding agent instruction files should Vite+ create?
  › ◼ AGENTS.md (Claude Code, Codex, Amp, OpenCode, and similar agents)
    ◻ GEMINI.md
    ◻ .github/copilot-instructions.md
    ◻ .cursor/rules/viteplus.mdc
    ◻ .aiassistant/rules/viteplus.md
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `escape`

```
VITE+ - The Unified Toolchain for the Web

■ Which coding agent instruction files should Vite+ create?
  AGENTS.md

Operation cancelled
```

## `vpt print-file .node-version`

```
20.20.2
```
