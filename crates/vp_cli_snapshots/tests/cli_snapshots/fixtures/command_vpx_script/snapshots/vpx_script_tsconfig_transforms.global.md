# vpx_script_tsconfig_transforms

tsconfig options that change the transform, standard and legacy decorators, accessor fields, and the parameter decorator error.

## `cd jsx-classic && vpx ./main.tsx`

"jsx": "react" with jsxFactory and jsxFragmentFactory

```
classic: <div id="greeting">hello</div> <fragment>fragment child</fragment>
```

## `cd jsx-automatic && vpx ./main.tsx`

"jsx": "react-jsx" with a jsxImportSource mapped by paths

```
automatic: <p>hello</p>
```

## `cd plain && vpx ./main.ts`

Native class fields without legacy decorators; verbatimModuleSyntax keeps the side-effect import

```
side effect kept by verbatimModuleSyntax
native class fields: true 1
```

## `cd plain && vpx ./decorators.ts`

Decorators without experimentalDecorators are standard ones; accessor fields run too

```
decorating method run
[running service]
```

## `cd plain && vpx ./accessors.ts`

Accessor fields with and without decorators: public, private, computed, static, and inherited

```
undecorated [ 2, 3, 4, 5, 6 ] own keys []
inherited [ 10, 1 ] 5
decorating accessor shared { isPrivate: false, isStatic: true }
decorating accessor #own { isPrivate: true, isStatic: true }
decorating accessor open { isPrivate: false, isStatic: false }
decorating accessor #closed { isPrivate: true, isStatic: false }
decorating accessor computed { isPrivate: false, isStatic: false }
decorated [ 20, 40, 60, 80, 100 ] after a write of 0 [ 2, 2, 2, 2, 2 ]
```

## `cd plain && VP_NODE_VERSION=22.18.0 vpx ./accessors.ts`

The off-thread hooks give the same values

```
undecorated [ 2, 3, 4, 5, 6 ] own keys []
inherited [ 10, 1 ] 5
decorating accessor shared { isPrivate: false, isStatic: true }
decorating accessor #own { isPrivate: true, isStatic: true }
decorating accessor open { isPrivate: false, isStatic: false }
decorating accessor #closed { isPrivate: true, isStatic: false }
decorating accessor computed { isPrivate: false, isStatic: false }
decorated [ 20, 40, 60, 80, 100 ] after a write of 0 [ 2, 2, 2, 2, 2 ]
```

## `cd plain && vpx ./field-names.ts`

A decorator reads and writes fields by their names

```
last-name Lovelace Lovelace! Lovelace!
table-name users users! users!
first-name Ada Ada! Ada!
[ 'first-name' ] false false
```

## `cd plain && vpx ./decorator-order.ts`

Decorators and initializers on a class and on its static and instance elements run in the TC39 order, as with tsx

```
evaluate outer class
evaluate inner class
evaluate field
evaluate accessor
evaluate outer method
evaluate inner method
evaluate getter
evaluate static field
evaluate static accessor
evaluate static method
call static accessor
call static method
call accessor
call inner method
call outer method
call getter
call static field
call field
call inner class
call outer class
addInitializer static method
value of static field
init static field
addInitializer static field
value of static accessor
init static accessor
addInitializer static accessor
static block
addInitializer inner class
addInitializer outer class
--- new Example()
addInitializer inner method
addInitializer outer method
addInitializer getter
value of field
init field
addInitializer field
value of accessor
init accessor
addInitializer accessor
constructor body
[
  'field, decorated',
  'accessor, decorated',
  'static field, decorated',
  'static accessor, decorated'
]
```

## `cd plain && VP_NODE_VERSION=22.18.0 vpx ./decorator-order.ts`

The off-thread hooks give the same order

```
evaluate outer class
evaluate inner class
evaluate field
evaluate accessor
evaluate outer method
evaluate inner method
evaluate getter
evaluate static field
evaluate static accessor
evaluate static method
call static accessor
call static method
call accessor
call inner method
call outer method
call getter
call static field
call field
call inner class
call outer class
addInitializer static method
value of static field
init static field
addInitializer static field
value of static accessor
init static accessor
addInitializer static accessor
static block
addInitializer inner class
addInitializer outer class
--- new Example()
addInitializer inner method
addInitializer outer method
addInitializer getter
value of field
init field
addInitializer field
value of accessor
init accessor
addInitializer accessor
constructor body
[
  'field, decorated',
  'accessor, decorated',
  'static field, decorated',
  'static accessor, decorated'
]
```

## `cd plain && vpx ./quoted-field.ts`

An instance field with a quoted name fails, because Oxc 0.164 loses the name

**Exit code:** 1

```
<repo>/packages/cli/dist/script-preload.cjs:1378
        if (typeof source === "string" && source.includes(`${OXC_NODE_HELPERS}decorateElement`) && LOST_FIELD_NAME.test(source)) throw new Error(lostFieldNameMessage(file));
                                                                                                                                       ^

Error: Failed to transform file://<workspace>/plain/quoted-field.ts: vpx does not support a standard decorator on an instance field with a quoted name, such as `@column 'first-name'`. Write the name in brackets: `@column ['first-name']`.
    at rejectLostFieldName (<repo>/packages/cli/dist/script-preload.cjs:1378:129)
    at load (<repo>/packages/cli/dist/script-preload.cjs:1617:2)
    at nextStep (node:internal/modules/customization_hooks:189:26)
    at loadWithHooks (node:internal/modules/customization_hooks:374:18)
    at #loadSync (node:internal/modules/esm/loader:865:14)
    at ModuleLoader.load (node:internal/modules/esm/loader:824:28)
    at ModuleLoader.loadAndTranslate (node:internal/modules/esm/loader:609:31)
    at #createModuleJob (node:internal/modules/esm/loader:640:36)
    at #getJobFromResolveResult (node:internal/modules/esm/loader:353:34)
    at ModuleLoader.getModuleJobForImport (node:internal/modules/esm/loader:321:41)

Node.js <version>
```

## `cd plain && VP_NODE_VERSION=22.18.0 vpx ./quoted-field.ts`

The off-thread hooks give the same error

**Exit code:** 1

```

node:internal/modules/run_main:123
    triggerUncaughtException(
    ^
Error: Failed to transform file://<workspace>/plain/quoted-field.ts: vpx does not support a standard decorator on an instance field with a quoted name, such as `@column 'first-name'`. Write the name in brackets: `@column ['first-name']`.
    at async nextLoad (node:internal/modules/esm/hooks:748:22)
    at async Hooks.load (node:internal/modules/esm/hooks:385:20)
    at async handleMessage (node:internal/modules/esm/worker:199:18)

Node.js <version>
```

## `cd plain && vpx ./parameter-decorator.ts`

A parameter decorator without experimentalDecorators fails with an error that names the option

**Exit code:** 1

```
<repo>/packages/cli/dist/script-preload.cjs:1616
        const result = callBinding(nextLoad, (next) => oxcNode.load(url, context, next, HELPER_MODULE_NAME));
                                                               ^

Error: Failed to transform file://<workspace>/plain/parameter-decorator.ts:

  x Decorators are not valid here.
   ,-[<workspace>/plain/parameter-decorator.ts:4:15]
 3 | class Service {
 4 |   constructor(@inject private readonly name: string) {}
   :               ^^^^^^^
 5 | }
   `----
  help: Parameter decorators require `experimentalDecorators` (legacy decorators).
    at <repo>/packages/cli/dist/script-preload.cjs:1616:57
    at callBinding (<repo>/packages/cli/dist/script-preload.cjs:1608:10)
    at load (<repo>/packages/cli/dist/script-preload.cjs:1616:17)
    at nextStep (node:internal/modules/customization_hooks:189:26)
    at loadWithHooks (node:internal/modules/customization_hooks:374:18)
    at #loadSync (node:internal/modules/esm/loader:865:14)
    at ModuleLoader.load (node:internal/modules/esm/loader:824:28)
    at ModuleLoader.loadAndTranslate (node:internal/modules/esm/loader:609:31)
    at #createModuleJob (node:internal/modules/esm/loader:640:36)
    at #getJobFromResolveResult (node:internal/modules/esm/loader:353:34) {
  code: 'GenericFailure'
}

Node.js <version>
```

## `cd legacy && vpx ./metadata.ts`

experimentalDecorators keeps the legacy decorators, with emitDecoratorMetadata and accessor fields

```
design:type table [ 'String' ]
column table undefined
design:type size [ 'Number' ]
column size [ 'get', 'set', 'enumerable', 'configurable' ]
design:paramtypes class [ 'Database' ]
inject parameter 0
service Users
users 3 no decorator Database {}
```

## `cd legacy && VP_NODE_VERSION=22.18.0 vpx ./metadata.ts`

The off-thread hooks give the same metadata

```
design:type table [ 'String' ]
column table undefined
design:type size [ 'Number' ]
column size [ 'get', 'set', 'enumerable', 'configurable' ]
design:paramtypes class [ 'Database' ]
inject parameter 0
service Users
users 3 no decorator Database {}
```
