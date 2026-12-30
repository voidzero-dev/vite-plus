# command_dotenv_schema

## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

# @type=url
API_URL=http://localhost:3000

# @required @sensitive
STRIPE_SECRET_KEY=
'`


## `vp dotenv check`

the required secret has no value

**Exit code:** 1

```

🚨🚨🚨  Configuration is currently invalid  🚨🚨🚨

❓ STRIPE_SECRET_KEY*  🔐sensitive
   └ undefined
   - Value is required but is currently empty
note: varlock loaded .env.schema.
```

## `vpt write-file .env.local 'STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vp dotenv check`

```
pass: Found no errors in 2 config items (2 have a value), loaded from .env.schema, .env.local
```

## `vp dotenv print`

the secret is masked

```
API_URL=http://localhost:3000
STRIPE_SECRET_KEY='sk▒▒▒▒▒'
```

## `vp dotenv print --format json`

```
{
  "API_URL": "http://localhost:3000",
  "STRIPE_SECRET_KEY": "sk▒▒▒▒▒"
}
```

## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

# @type=url
API_URL=http://localhost:3000

# @required @sensitive
STRIPE_SECRET_KEY=

# @sensitive
LOG_LEVEL=info

GREETING='\''it is $(date), `whoami`'\''
'`


## `vp dotenv check`

varlock has a warning for a short sensitive value

```
pass: Found no errors in 4 config items (4 have a value), loaded from .env.schema, .env.local
warn: varlock has warnings for 1 item: LOG_LEVEL. Run `vp dotenv explain` to see them.
```

## `vp dotenv print --format shell`

a shell runs nothing of a value

```
export API_URL='http://localhost:3000'
export STRIPE_SECRET_KEY='sk▒▒▒▒▒'
export LOG_LEVEL='in▒▒▒▒▒'
export GREETING='it is $(date), `whoami`'
```
