# dotenv_init_env_dir

vp dotenv init in an app whose config sets envDir: the schema belongs next to the env files, and the files of the project get the setup.

## `vp install --ignore-scripts`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({ envDir: '\''env'\'' });
'`


## `vpt mkdir env`


## `vpt write-file env/.env 'VITE_API_URL=https://api.example.com
'`


## `vp dotenv init`

init names the directory to use

**Exit code:** 1

```
error: vite.config.ts reads its env files from env, so the Vite commands look for .env.schema there. Run `vp dotenv init` in that directory.
```

## `cd shop/env && vp dotenv init`

```
pass: Created .env.schema with 1 item from .env
  public           VITE_API_URL
  changed          env.d.ts, ../tsconfig.json, ../vite.config.ts
pass: Found no errors in 1 config item (1 has a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file tsconfig.json`

```
{
  "compilerOptions": { "strict": true, "skipLibCheck": true },
  "include": ["src", "env/env.d.ts"]
}
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

export default defineConfig({ fmt: { ignorePatterns: ['env/env.d.ts'] }, envDir: 'env' });
```
