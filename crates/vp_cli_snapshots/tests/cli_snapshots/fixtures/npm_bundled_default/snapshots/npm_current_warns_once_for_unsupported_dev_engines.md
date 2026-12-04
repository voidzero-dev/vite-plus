# npm_current_warns_once_for_unsupported_dev_engines

## `vpt json-edit package.json devEngines.packageManager '{"name":"vlt","onFail":"warn"}'`


## `vp env current pm --json`

Warn once about the unsupported manager and fall back to bundled npm from the lockfile

```
warn: devEngines.packageManager "vlt" is not supported (supported: pnpm, yarn, npm, bun)
{
  "package_manager": {
    "name": "npm",
    "version": "unknown",
    "source": "Node.js bundled npm",
    "project_root": "<workspace>",
    "bin_paths": {
      "npm": "<home>/.vite-plus/js_runtime/node/<version>/bin/npm",
      "npx": "<home>/.vite-plus/js_runtime/node/<version>/bin/npx"
    },
    "installed": false,
    "mode": "managed"
  }
}
```
