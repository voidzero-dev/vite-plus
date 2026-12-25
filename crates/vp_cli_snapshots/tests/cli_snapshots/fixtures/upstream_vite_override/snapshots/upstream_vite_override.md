# upstream_vite_override

Ecosystem CI replaces every `vite` dependency with upstream Vite. `vp pack` then runs the Rolldown of that Vite, and the Vite commands accept the replacement only with VP_USE_PROJECT_VITE=1.

## `vp install`


## `vpt list-dir packed`

The postinstall script ran `vp pack`.

```
index.d.mts
index.mjs
style.css
```

## `vp build`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: Failed to resolve vite command: GenericFailure, Expected @voidzero-dev/vite-plus-core@<version>, but found vite@8.4.6 at <workspace>/node_modules/.pnpm/vite@8.4.6/node_modules/vite/package.json. Run `vp migrate` to align the Vite alias, then run `vp install`. To run this Vite, set `VP_USE_PROJECT_VITE=1`.
```

## `VP_USE_PROJECT_VITE=1 vp build`

```
VITE+ - The Unified Toolchain for the Web

Build runs upstream Vite 8.4.6: true
✓ 5 modules transformed.
computing gzip size...
dist/index.html                 <size> kB │ gzip: <size> kB
dist/assets/index-<hash>.css  <size> kB │ gzip: <size> kB
dist/assets/index-<hash>.js   <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vp run build:upstream`

`vp run` resolves `vp build` in its own process, so the resolver reads the prefix of the script.

```
VITE+ - The Unified Toolchain for the Web

$ VP_USE_PROJECT_VITE=1 vp build --logLevel error ⊘ cache disabled
Build runs upstream Vite 8.4.6: true
```

## `VP_USE_PROJECT_VITE=1 vp run nested-build`

```
VITE+ - The Unified Toolchain for the Web

$ node run-command.mjs vp build --logLevel error
Build runs upstream Vite 8.4.6: true
```

## `vp run nested-build`

Without the variable, `vp run` does not restore the cached build.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

$ node run-command.mjs vp build --logLevel error ○ cache miss: env 'VP_USE_PROJECT_VITE' removed, executing
error: Failed to resolve vite command: GenericFailure, Expected @voidzero-dev/vite-plus-core@<version>, but found vite@8.4.6 at <workspace>/node_modules/.pnpm/vite@8.4.6/node_modules/vite/package.json. Run `vp migrate` to align the Vite alias, then run `vp install`. To run this Vite, set `VP_USE_PROJECT_VITE=1`.
```

## `VP_USE_PROJECT_VITE=1 vp run nested-run`

The variable also reaches the tasks of a nested `vp run`.

```
VITE+ - The Unified Toolchain for the Web

$ node run-command.mjs vp run nested-build
$ node run-command.mjs vp build --logLevel error ◉ cache hit, replaying
Build runs upstream Vite 8.4.6: true

---
vp run: cache hit, <duration> saved.
```

## `vp run nested-run`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

$ node run-command.mjs vp run nested-build ○ cache miss: env 'VP_USE_PROJECT_VITE' removed, executing
$ node run-command.mjs vp build --logLevel error ○ cache miss: env 'VP_USE_PROJECT_VITE' removed, executing
error: Failed to resolve vite command: GenericFailure, Expected @voidzero-dev/vite-plus-core@<version>, but found vite@8.4.6 at <workspace>/node_modules/.pnpm/vite@8.4.6/node_modules/vite/package.json. Run `vp migrate` to align the Vite alias, then run `vp install`. To run this Vite, set `VP_USE_PROJECT_VITE=1`.
```

## `vp test run`

```
VITE+ - The Unified Toolchain for the Web

 RUN  <version> <workspace>

 ✓ src/identity.test.ts (1 test) <duration>
   ✓ vite-plus exports the APIs of the overriding Vite <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vp lint --type-aware --type-check pack-types.ts`

The declarations of `vite-plus/pack` find the Rolldown types of upstream Vite, so TypeScript rejects the two wrong values.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

  × typescript(TS2322): Type 'number' is not assignable to type 'string'.
   ╭─[pack-types.ts:5:64]
 4 │ // values are wrong, so each one must give an error.
 5 │ export const chunk: Pick<Rolldown.OutputChunk, 'fileName'> = { fileName: 1 };
   ·                                                                ────────
 6 │ export const config: PackUserConfig = { dts: { oxc: { stripInternal: 'yes' } } };
   ╰────

  × typescript(TS2322): Type 'string' is not assignable to type 'boolean | undefined'.
   ╭─[pack-types.ts:6:55]
 5 │ export const chunk: Pick<Rolldown.OutputChunk, 'fileName'> = { fileName: 1 };
 6 │ export const config: PackUserConfig = { dts: { oxc: { stripInternal: 'yes' } } };
   ·                                                       ─────────────
   ╰────

Found 0 warnings and 2 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vpt json-edit node_modules/vite/package.json name @voidzero-dev/vite-plus-core`


## `VP_USE_PROJECT_VITE=1 vp build`

The variable does not accept a stale core.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: Failed to resolve vite command: GenericFailure, Expected @voidzero-dev/vite-plus-core@<version>, but found @voidzero-dev/vite-plus-core@<version> at <workspace>/node_modules/.pnpm/vite@8.4.6/node_modules/vite/package.json. Run `vp migrate` to align the Vite alias, then run `vp install`.
```
