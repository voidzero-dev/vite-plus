# vpx_script_tsconfig_transforms

tsconfig options that change the transform, standard decorators, and the parameter decorator error.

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

## `cd plain && vpx ./parameter-decorator.ts`

A parameter decorator without experimentalDecorators fails with an error that names the option

**Exit code:** 1

```
<repo>/packages/cli/dist/script-preload.cjs:542
        const result = oxcNode.load(url, context, nextLoad, HELPER_MODULE_NAME);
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
    at load (<repo>/packages/cli/dist/script-preload.cjs:542:25)
    at nextStep (node:internal/modules/customization_hooks:189:26)
    at loadWithHooks (node:internal/modules/customization_hooks:374:18)
    at #loadSync (node:internal/modules/esm/loader:865:14)
    at ModuleLoader.load (node:internal/modules/esm/loader:824:28)
    at ModuleLoader.loadAndTranslate (node:internal/modules/esm/loader:609:31)
    at #createModuleJob (node:internal/modules/esm/loader:640:36)
    at #getJobFromResolveResult (node:internal/modules/esm/loader:353:34)
    at ModuleLoader.getModuleJobForImport (node:internal/modules/esm/loader:321:41)
    at async onImport.tracePromise.__proto__ (node:internal/modules/esm/loader:680:25) {
  code: 'GenericFailure'
}

Node.js <version>
```
