# migration_unknown_editor

## `vp migrate --no-interactive --no-hooks --no-agent --editor vscod`

an unknown editor name shows the supported names, and the migration continues

```
VITE+ - The Unified Toolchain for the Web

▲ Unknown editor "vscod". Use vscode, zed, or jetbrains.
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied, 1 file had imports rewritten
```

## `vpt stat-file .vscode --assert missing`

```
.vscode: missing
```
