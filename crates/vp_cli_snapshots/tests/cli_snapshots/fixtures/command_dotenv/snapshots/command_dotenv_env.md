# command_dotenv_env

--env selects the env files of an environment, for the values and for a command.

## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

# @type=url
API_URL=http://localhost:3000

# @required @sensitive
STRIPE_SECRET_KEY=
'`


## `vpt write-file .env.production 'API_URL=https://api.example.com
STRIPE_SECRET_KEY=sk_live_1234567890abcdef
'`


## `vpt write-file print-env.mjs 'console.log(process.env.API_URL, process.env.STRIPE_SECRET_KEY);
'`


## `vp dotenv check --env production`

```
pass: Found no errors in 2 config items (2 have a value), loaded from .env.schema, .env.production
```

## `vp dotenv check --env prod`

no env file has this name, and the secret has no value

**Exit code:** 1

```

🚨🚨🚨  Configuration is currently invalid  🚨🚨🚨

❓ STRIPE_SECRET_KEY*  🔐sensitive
   └ undefined
   - Value is required but is currently empty
warn: varlock loaded no .env.prod or .env.prod.local file for `--env prod`. Check the environment name.
note: varlock loaded .env.schema.
```

## `vp dotenv explain API_URL --env prod`

the same warning, before the value of another environment

```
warn: varlock loaded no .env.prod or .env.prod.local file for `--env prod`. Check the environment name.

  API_URL

  Type: url
  Properties: required, public

  Resolved value
    "http://localhost:3000" (string)

  Value source
    static value from .env.schema

  All definitions (1 source, highest priority first)
    1. .env.schema (schema)
       value: static value
       decorators: @type
```

## `vp dotenv exec -- node print-env.mjs`

the command does not run with an invalid config

**Exit code:** 1

```

🚨🚨🚨  Configuration is currently invalid  🚨🚨🚨

❓ STRIPE_SECRET_KEY*  🔐sensitive
   └ undefined
   - Value is required but is currently empty

💥 [varlock] Invalid env vars: STRIPE_SECRET_KEY 💥
```

## `vp dotenv exec --env production -- node print-env.mjs`

varlock masks the secret in piped output

```
https://api.example.com sk▒▒▒▒▒
```

## `vp dotenv exec --env production --no-redact -- node print-env.mjs`

--no-redact leaves the output as it is

```
https://api.example.com sk_live_1234567890abcdef
```

## `vpt write-file package.json '{ "name": "app", "varlock": { "filter": "API_*" } }
'`


## `vp dotenv exec --env production -- node print-env.mjs`

varlock cannot filter the env that it gets

**Exit code:** 1

```
error: `vp dotenv exec --env` does not work with `varlock.filter` in package.json. Select the environment with @currentEnv in .env.schema instead.
```

## `vpt write-file package.json '{ "name": "app" }
'`


## `vpt write-file .env.schema '# @defaultRequired=infer
# ---

# @public @type=url
API_URL=http://localhost:3000

# @required
STRIPE_SECRET_KEY=

DOOR_CODE=
'`


## `vpt write-file .env.production.local 'DOOR_CODE=482913
'`


## `vp dotenv exec --env production -- node print-env.mjs`

varlock masks no number

```
https://api.example.com sk▒▒▒▒▒
warn: The output of the command can show DOOR_CODE, because varlock does not mask a number. Set `@type=string`, or mark the item `@public`.
```
