# command_dotenv_scan

vp dotenv scan looks for plaintext copies of sensitive values and never prints one.

## `git init -q`


## `vpt write-file .gitignore '*.local
dist
'`


## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

# @type=url
API_URL=http://localhost:3000

# @required @sensitive
STRIPE_SECRET_KEY=

# @required @sensitive
DEPLOY_TOKEN=
'`


## `vpt write-file .env.local 'STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vpt write-file src/main.ts 'export const key = process.env.STRIPE_SECRET_KEY;
'`


## `vpt write-file dist/main.js 'const key = '\''sk_test_1234567890abcdef'\'';
'`


## `vp dotenv scan`

without .env.local and dist, which Git ignores

```
warn: The scan does not look for DEPLOY_TOKEN, because varlock could not resolve the value. Run `vp dotenv check` to see why.
pass: Found no plaintext copies of 1 sensitive value (scanned 3 files)
```

## `vp dotenv scan dist`

a directory that the user names

**Exit code:** 1

```
warn: The scan does not look for DEPLOY_TOKEN, because varlock could not resolve the value. Run `vp dotenv check` to see why.
error: Found plaintext copies of sensitive values:
  STRIPE_SECRET_KEY: dist/main.js:1:14
Remove them, and replace each secret that was committed or published. If a value is not a secret, mark its item `@public` in .env.schema.
```

## `vp dotenv scan --include-ignored`

.env.local holds the value and is not a copy

**Exit code:** 1

```
warn: The scan does not look for DEPLOY_TOKEN, because varlock could not resolve the value. Run `vp dotenv check` to see why.
error: Found plaintext copies of sensitive values:
  STRIPE_SECRET_KEY: dist/main.js:1:14
Remove them, and replace each secret that was committed or published. If a value is not a secret, mark its item `@public` in .env.schema.
```

## `vp dotenv scan build`

a path that does not exist is an error

**Exit code:** 1

```
error: No file or directory matches build
```

## `vpt write-file packages/app/config.ts 'export const key = '\''sk_test_1234567890abcdef'\'';
'`


## `git add packages`


## `vpt write-file packages/app/config.ts 'export const key = process.env.STRIPE_SECRET_KEY;
'`


## `vp dotenv scan`

the file in the working tree is clean

```
warn: The scan does not look for DEPLOY_TOKEN, because varlock could not resolve the value. Run `vp dotenv check` to see why.
pass: Found no plaintext copies of 1 sensitive value (scanned 4 files)
```

## `vp dotenv scan --staged`

the next commit still has the value

**Exit code:** 1

```
warn: The scan does not look for DEPLOY_TOKEN, because varlock could not resolve the value. Run `vp dotenv check` to see why.
error: Found plaintext copies of sensitive values:
  STRIPE_SECRET_KEY: packages/app/config.ts:1:21
Remove them, and replace each secret that was committed or published. If a value is not a secret, mark its item `@public` in .env.schema.
```

## `git add packages`


## `vp dotenv scan --staged`

```
warn: The scan does not look for DEPLOY_TOKEN, because varlock could not resolve the value. Run `vp dotenv check` to see why.
pass: Found no plaintext copies of 1 sensitive value (scanned 1 file)
```

## `vpt write-file .env.schema '# @defaultRequired=infer
# ---

DOOR_CODE=482913

DEPLOY_TOKEN=
'`


## `vpt rm .env.local`


## `vp dotenv scan`

without a value to look for, there is no `pass` line

```
note: The scan does not look for DEPLOY_TOKEN: no value here.
note: The scan does not look for DOOR_CODE: a short value, such as a port or `false`, also occurs by accident.
warn: The scan had no value to look for.
```

## `vpt write-file .varlock-frozen-env '{ "config": {} }
'`


## `vp dotenv scan`

a file of `varlock freeze` has every value, unless it is encrypted

**Exit code:** 1

```
note: The scan does not look for DEPLOY_TOKEN: no value here.
note: The scan does not look for DOOR_CODE: a short value, such as a port or `false`, also occurs by accident.
error: .varlock-frozen-env has every value in plaintext. Set `_VARLOCK_ENV_KEY` and run `vp exec varlock freeze` again to encrypt it.
```
