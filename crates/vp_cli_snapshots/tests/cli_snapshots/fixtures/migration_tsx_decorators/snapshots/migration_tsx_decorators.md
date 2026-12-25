# migration_tsx_decorators

A script with standard decorators prints the same output with the published tsx and, after the migration, with vpx and vite-plus/register. The local registry supplies tsx, and the migration installs the packed Vite+.

## `vp install`


## `vp run seed`

Before the migration, tsx runs the script

```
$ tsx scripts/seed.ts ⊘ cache disabled
call accessor role
call method greet
call field source
call field name
call class User
initialize field source
initialize class User
initialize method greet
initialize field name
initialize accessor role
Ada is ADMIN from seed
users [Object: null prototype] { columns: [ 'role', 'source', 'name' ] }
```

## `vp run preload`

The tsx preload gives the same output

```
$ node --import tsx scripts/seed.ts ⊘ cache disabled
call accessor role
call method greet
call field source
call field name
call class User
initialize field source
initialize class User
initialize method greet
initialize field name
initialize accessor role
Ada is ADMIN from seed
users [Object: null prototype] { columns: [ 'role', 'source', 'name' ] }
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● tsx scripts detected. Auto-migrating to Vite+...
● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied
• tsx scripts migrated to Vite+
```

## `vpt print-file package.json`

The scripts use vpx and vite-plus/register, and the tsx devDependency is gone

```
{
  "name": "migration-tsx-decorators",
  "private": true,
  "type": "module",
  "scripts": {
    "seed": "vpx scripts/seed.ts",
    "preload": "node --import vite-plus/register scripts/seed.ts"
  },
  "devDependencies": {
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@11.24.0"
}
```

## `vpt stat-file node_modules/tsx --assert missing`

No later step can use tsx

```
node_modules/tsx: missing
```

## `vp run seed`

vpx gives the same decorator order and values as tsx

```
$ vpx scripts/seed.ts ⊘ cache disabled
call accessor role
call method greet
call field source
call field name
call class User
initialize field source
initialize class User
initialize method greet
initialize field name
initialize accessor role
Ada is ADMIN from seed
users [Object: null prototype] { columns: [ 'role', 'source', 'name' ] }
```

## `vp run preload`

So does vite-plus/register

```
$ node --import vite-plus/register scripts/seed.ts ⊘ cache disabled
call accessor role
call method greet
call field source
call field name
call class User
initialize field source
initialize class User
initialize method greet
initialize field name
initialize accessor role
Ada is ADMIN from seed
users [Object: null prototype] { columns: [ 'role', 'source', 'name' ] }
```
