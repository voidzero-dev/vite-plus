# dotenv_vite_library

A library build keeps its external function when the varlock integration adds its own external id.

## `vp install --ignore-scripts`


## `vpt write-file .env 'STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vpt write-file src/lib.ts 'export { ref } from '\''vue'\'';
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  build: {
    lib: { entry: '\''src/lib.ts'\'', formats: ['\''es'\''], fileName: '\''lib'\'' },
    rolldownOptions: { external: (id) => id === '\''vue'\'' },
  },
});
'`


## `vp build`

```
✓ 3 modules transformed.
computing gzip size...
dist/lib.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/lib.js 'from "vue"'`

vue stays external

```
dist/lib.js: found "from \"vue\""
```
