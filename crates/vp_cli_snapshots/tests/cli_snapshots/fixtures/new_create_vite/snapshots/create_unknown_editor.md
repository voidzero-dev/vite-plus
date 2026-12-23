# create_unknown_editor

## `vp create vite:library --directory unknown-editor --no-interactive --no-git --no-hooks --no-agent --editor cursor`

an unknown editor name shows the supported names, and the project is still created

```
▲ Unknown editor "cursor". Use vscode, zed, or jetbrains.
◇ Scaffolded unknown-editor with TypeScript library
• Node <version>  pnpm <version>
→ Next: cd unknown-editor && vp run
```

## `vpt stat-file unknown-editor/package.json --assert file`

```
unknown-editor/package.json: file
```

## `vpt stat-file unknown-editor/.vscode --assert missing`

```
unknown-editor/.vscode: missing
```
