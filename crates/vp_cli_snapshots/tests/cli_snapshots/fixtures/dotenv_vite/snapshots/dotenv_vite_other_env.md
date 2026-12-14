# dotenv_vite_other_env

A production build with another @currentEnv: a value that only .env.production sets does not reach client code.

## `vp install --ignore-scripts`


## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# @currentEnv=$APP_ENV
# ---

# @public @type=enum(development, staging, production)
APP_ENV=development

# @type=url
VITE_API_URL=https://api.example.com

# @optional @type=url
VITE_SITE=
'`


## `vpt write-file .env.production 'VITE_SITE=not-a-url
'`


## `vpt write-file src/main.ts 'document.body.textContent = import.meta.env.VITE_API_URL + '\'' '\'' + import.meta.env.VITE_SITE;
'`


## `APP_ENV=staging vp build`

varlock loads .env.staging, so the VITE_SITE of .env.production is removed, with a warning

```
Removed values from import.meta.env that come from an env file that varlock does not load, such as .env.production: VITE_SITE. varlock does not validate them, and ENV does not have them. Set the values in a file that varlock loads, or select the environment of the file through @currentEnv.
✓ 3 modules transformed.
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✅ No sensitive values found in config - nothing to scan for.
✓ built in <duration>
```

## `vpt grep-file dist/assets/index.js https://api.example.com`

a value that varlock resolved is inlined

```
dist/assets/index.js: found "https://api.example.com"
```

## `vpt grep-file dist/assets/index.js not-a-url`

the value of the file that varlock does not load is not

**Exit code:** 1

```
dist/assets/index.js: missing "not-a-url"
pattern not found
```

## `APP_ENV=production vp build`

with APP_ENV=production, varlock loads the file and rejects the value

**Exit code:** 1

```

🚨🚨🚨  Configuration is currently invalid  🚨🚨🚨

❌ VITE_SITE
   └ "not-a-url"
   - Invalid URL

[varlock] ⚠️ config is invalid — fix the error(s) above to continue

[varlock] config is invalid — cannot proceed with build
```
