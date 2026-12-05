# create_generator_pnpm_no_catalog

A generator in a workspace without catalog entries installs, runs, and emits a project that passes type checking.

## `vp create vite:generator --no-interactive --directory tools/my-generator --no-agent --no-editor`


## `vpt print-file tools/my-generator/package.json`

```
{
  "name": "my-generator",
  "version": "0.0.0",
  "private": true,
  "description": "A starter for creating a Vite+ code generator.",
  "keywords": [
    "vite-plus-generator"
  ],
  "bin": "./bin/index.ts",
  "type": "module",
  "scripts": {
    "test": "vp test",
    "dev": "node bin/index.ts"
  },
  "dependencies": {
    "bingo": "^0.16.0",
    "bingo-fs": "^0.8.0",
    "zod": "^4.4.3"
  },
  "devDependencies": {
    "@types/node": "^26.6.5",
    "typescript": "^7.0.2"
  },
  "engines": {
    "node": ">=22.18.0"
  }
}
```

## `vp install`


## `vp create my-generator --no-interactive --no-agent --no-editor -- --directory generated --name generated --offline`


## `vpt print-file tools/generated/tsconfig.json`

```
{
  "compilerOptions": {
    "declaration": true,
    "esModuleInterop": true,
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "lib",
    "rootDir": "src",
    "skipLibCheck": true,
    "strict": true,
    "target": "ES2022"
  },
  "include": ["src"]
}
```

## `vp check tools/generated`

```
pass: All 3 files are correctly formatted (<duration>, <n> threads)
pass: Found no warnings, lint errors, or type errors in 1 file (<duration>, <n> threads)
```
