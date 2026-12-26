# script_import_watch_reports_vite_config

Vite's loadConfigFromFile() imports a bundle of the config and deletes it. The loader does not report that bundle to the watcher, so the deletion does not start another run. Node.js 24.22.1 also reports the imports of a worker itself.

## `node verify-watch-config.mjs`

```
main thread ran vite.config.ts.timestamp-<ms>-<hex>.mjs
reported main.ts, value.ts
worker ran vite.config.ts.timestamp-<ms>-<hex>.mjs
reported main.ts, value.ts
```

## `VP_NODE_VERSION=24.22.1 node verify-watch-config.mjs`

```
main thread ran vite.config.ts.timestamp-<ms>-<hex>.mjs
reported main.ts, value.ts
worker ran vite.config.ts.timestamp-<ms>-<hex>.mjs
reported main.ts, value.ts
```
