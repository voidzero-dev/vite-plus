# script_import_glob

The public preload expands import.meta.glob as vpx does, whatever oxc-node's own switch says.

## `node --import=vite-plus/register ./src/glob.ts`

```
./routes/health.ts health
```

## `OXC_IMPORT_GLOB=0 node --import=vite-plus/register ./src/glob.ts`

```
./routes/health.ts health
```
