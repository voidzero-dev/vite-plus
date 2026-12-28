# command_dotenv_explain_once

A command with --env calls the function of an item once, and `explain` also one in the header.

## `vpt write-file stamp.cjs 'const fs = require('\''node:fs'\'');

fs.appendFileSync('\''calls.txt'\'', '\''call\n'\'');
console.log(fs.readFileSync('\''calls.txt'\'', '\''utf8'\'').split('\''\n'\'').length - 1);
'`


## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

CALLS=exec("node stamp.cjs")
'`


## `vpt write-file .env.production 'LOG_LEVEL=info
'`


## `vp dotenv explain CALLS --env production`

the first call

```

  CALLS

  Type: string
  Properties: required, public

  Resolved value
    "1" (string)

  Value source
    exec() from .env.schema

  All definitions (1 source, highest priority first)
    1. .env.schema (schema)
       value: exec()
```

## `vp dotenv explain --env production`

the second call

```
-- Resolved config --
✅ CALLS*
   └ "2"
🧐 LOG_LEVEL*  🔐sensitive
   └ in▒▒▒▒▒
   - [WARNING] Value is very short! Is it actually sensitive?
     Can cause issues with redaction and proxy response scrubbing if the value appears elsewhere.
     Mark as `@sensitive=false`, or add `@sensitive={allowShortValue=true}` to hide this warning.
```

## `vp dotenv exec --env production -- node -p process.env.CALLS`

the third call

```
3
```

## `vpt write-file bulk.cjs 'const fs = require('\''node:fs'\'');

fs.appendFileSync('\''calls.txt'\'', '\''call\n'\'');
console.log(JSON.stringify({ CALLS: fs.readFileSync('\''calls.txt'\'', '\''utf8'\'').split('\''\n'\'').length - 1 }));
'`


## `vpt write-file .env.schema '# @defaultSensitive=false
# @setValuesBulk(exec("node bulk.cjs"), format=json)
# ---

CALLS=
'`


## `vp dotenv explain CALLS --env production`

the fourth call

```

  CALLS

  Type: string
  Properties: required, public

  Resolved value
    "4" (string)
    coerced from 4 (number)

  Value source
    static value from .env.schema

  All definitions (1 source, highest priority first)
    1. .env.schema (schema)
       value: static value
```

## `vpt write-file shared/.env.schema '# @currentEnv=$APP_ENV
# ---

APP_ENV=development
'`


## `vpt write-file .env.schema '# @defaultSensitive=false
# @import(./shared/, enabled=eq($REGION, eu))
# ---

REGION=us
CALLS=exec("node stamp.cjs")
'`


## `vp dotenv explain CALLS --env production`

the fifth call, after varlock decided about the import

```

  CALLS

  Type: string
  Properties: required, public

  Resolved value
    "5" (string)

  Value source
    exec() from .env.schema

  All definitions (1 source, highest priority first)
    1. .env.schema (schema)
       value: exec()
```

## `REGION=eu vp dotenv explain CALLS --env production`

the import selects the environment

**Exit code:** 1

```
error: --env production would be ignored, because shared/.env.schema selects the environment with @currentEnv. Set APP_ENV instead, for example `APP_ENV=production vp dotenv explain`.
```
