# Upgrade to Vitest 5

Vite+ bundles Vitest `5.1.2`. Use Node `^22.18.0 || ^24.11.0 || >=26.0.0` for the CLI and tests.

## Before you migrate

Run `vp migrate` from the workspace root before updating dependencies by hand. Keep the original lockfile and installed packages available so the migration can identify the source Vitest version, including the runner inside an older `vite-plus` installation.

Upgrade projects older than Vitest 4 to v4 before running this migration. If the original version cannot be determined, restore and install the original lockfile, then rerun `vp migrate`.

```bash
vp migrate
vp install
vp check
vp test
```

Read the file-specific review report before committing the result. The migration stops before dependency updates for conflicting `test.api` and `test.browser.api` settings or removed runtime APIs without a supported replacement. Resolve these blockers and run the command again. You can finish safe edits with a successful exit status while review items remain.

You can keep equivalent static `test.api` and `test.browser.api` values, including objects with different property order or quote styles. The migration removes the redundant `browser.api`. Choose one configuration for conflicting values or expressions that need evaluation; v5 uses one API server.

## Node runtime

The migration upgrades incompatible runtime pins to the nearest supported minimum before installing dependencies. For example, `20.19.0` becomes `22.18.0`, `24.10.0` becomes `24.11.0`, and `25.9.0` becomes `26.0.0`. Supported pins stay unchanged. Unresolved selectors still need review.

Keep your library's public `engines.node` contract separate from its test runtime. The migration does not change that contract. You do not need to review an engine range with a supported minimum, such as `>=22.19.0`, or a whole supported major, such as `24.x`. Use a concrete runtime pin at or above the supported minimum for that major.

The Node compatibility checks cover `.node-version`, `.nvmrc`, and the `engines.node`, `devEngines.runtime`, and `volta.node` declarations in `package.json`. Node versions in CI workflows, containers, and other files are outside the scope of these checks.

## Preserve existing behavior

Preview builds link to the PR documentation site for Vite+ guidance. Release builds use `viteplus.dev`. Links to upstream Vitest documentation stay the same.

For v4 configs, the migration adds compatibility settings where you omitted the corresponding option. Explicit settings take precedence. Beside each added setting, you get a comment with the reason, guidance for adopting v5 behavior, and links to the cleanup checklist and the Vitest migration guide:

```ts
test: {
  // Vitest v4 compatibility: preserve mock call history.
  // Remove after tests no longer rely on calls from setup or earlier tests.
  // https://viteplus.dev/guide/vitest-v5#remove-unneeded-compatibility-settings
  // https://vitest.dev/guide/migration/#clearmocks-is-enabled-by-default
  clearMocks: false,
}
```

| Added setting                                                                                                               | Behavior to check before removing it                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [`test.clearMocks: false`](https://vitest.dev/guide/migration/#clearmocks-is-enabled-by-default)                            | Check assertions that depend on mock calls from setup, `beforeAll`, or earlier tests. V5 clears that history before each test.          |
| [`test.sharedViteServer: false`](https://vitest.dev/guide/migration/#inline-projects-share-the-vite-server-by-default)      | Check plugins and config hooks with a shared server. V5 initializes them once for eligible inline projects.                             |
| [Inline `extends: false`](https://vitest.dev/guide/migration/#inline-projects-inherit-the-root-config-by-default)           | Check inherited root options, plugins, and setup files. V5 merges arrays, so avoid duplicate setup.                                     |
| [`browser.locators.exact: false`](https://vitest.dev/guide/migration/#locators-are-strict-by-default)                       | Update locators for full, case-sensitive matches, or opt out on individual locators.                                                    |
| [Glob threshold `perFile: true`](https://vitest.dev/guide/migration/#glob-coverage-thresholds-no-longer-inherit-perfile)    | Keep for per-file coverage enforcement. Remove to check matching files as a group.                                                      |
| [`fakeTimers.toNotFake: ['Temporal']`](https://vitest.dev/guide/migration/#fake-timers-and-setsystemtime-now-mock-temporal) | Check tests that use the global Temporal polyfill with fake timers. Remove only `Temporal` to use mocked time; retain other exclusions. |

The migration adds a setting only where it can read your options directly in the config, because an added setting could otherwise override one of yours. It adds none of them with `mergeConfig`, a spread that can set `test` options, or your own wrapper function, and no glob `perFile` when `coverage` or `thresholds` is a variable or contains a spread. Not all of these cases give a review item, so compare your config with this table after the migration.

New projects use v5 defaults. You may be able to remove some generated compatibility settings with no code changes or small, localized fixes. Follow the checks below before removing them. These options remain supported in v5; keep compatibility for now if removal requires extensive test changes.

The migration leaves your existing settings and comments untouched. It does not add comments to settings from an earlier migration, since it cannot distinguish those settings from your own choices. Repeated runs do not duplicate comments or restore comments you removed.

If your project has no test config, you can use the v5 defaults without a review prompt or a new compatibility config. Other migration steps, such as merging lint configuration, can create `vite.config.ts`; the v4 compatibility settings apply to that new config during the same migration.

After upgrading to v5, you can rerun `vp migrate` without reapplying v4 compatibility defaults, including in projects without a config. Finish the dependency installation before rerunning migration.

Resolve or save the first run's review report before discarding the original dependencies. Later runs use the current Vitest version and files, so they might not repeat reviews that depended on the original v4 behavior.

### Remove unneeded compatibility settings

First, validate the migrated project with its compatibility settings intact. Then use the migration diff and the `Vitest v4 compatibility` comments to identify additions in root, workspace, and inline project configs. Leave pre-existing user settings and settings with an unclear origin unchanged.

Remove one added setting at a time. Check which value the project uses after removal, including inherited options, plugins, and setup files. First run the affected suites without code changes. Include browser and coverage runs where relevant; a passing Node suite does not validate browser locators. For `fakeTimers.toNotFake`, remove only the added `Temporal` entry and retain other exclusions.

You can make small, localized application, test, or setup fixes that preserve test intent, such as correcting a locator or adjusting mock setup in a few tests. Keep assertions and test coverage intact, and review any snapshot changes. If removal requires widespread test edits or shared setup refactoring, keep compatibility for now and record the follow-up work.

Keep a removal if the affected tests pass, run the same test set without new skips, and support the resulting behavior. Remove its generated comment too. Restore the setting and comment if validation still fails, required suites cannot run, or the result remains uncertain. Undo only cleanup-specific trial edits; preserve completed migration fixes and unrelated work. Distinguish a deferred rewrite from a setting you could not validate.

Passing tests do not prove that coverage enforcement is unchanged. Keep generated glob-threshold `perFile: true` settings unless you intend to switch from per-file thresholds to aggregate checking. An agent should request your approval for that change. See [Vitest's coverage threshold migration](https://vitest.dev/guide/migration/#glob-coverage-thresholds-no-longer-inherit-perfile).

After the individual checks, run the full validation suite with the accepted removals together. Report the config path, removal decision, code changes, validation commands and results, and any remaining work for each candidate. If you retain an option as a project choice, replace its compatibility comment with that reason.

## Source changes

The migration uses syntax and import bindings for targeted edits. You get a review item for dynamic options, ambiguous wrappers, or a callback whose contract cannot accept `async`.

```ts
// Before
test.sequential('result', () => {
  expect(result).resolves.toBe(42);
});

// After
test('result', { concurrent: false }, async () => {
  await expect(result).resolves.toBe(42);
});
```

In browser tests, use `toMatchTextContent` for v4 string and regular-expression assertions. The v4 string matcher accepted partial text, so identical text in a fixture does not prove that you intended v5's exact match. Choose `toHaveTextContent` yourself if you want the new semantics.

Keep Node `@testing-library/jest-dom` assertions unchanged. In a mixed Node/browser package, the migration checks static project membership before renaming a matcher. You must review shared files, dynamic configs, and command-line browser overrides. Calls through `expect.element()` identify browser assertions without that ambiguity.

Await `render` from `vitest-browser-vue` and `vitest-browser-svelte` before querying its result. Replace `toThrow('')` and `toThrowError('')` with `/^$/` to keep assertions for an empty message.

For programmatic config loading, replace `{ viteConfig, vitestConfig }` destructuring with the return value from `resolveConfig()` and its `.test` property. Direct migrated `vitest list` commands get `--no-static-parse`; supported `Vitest.collect(filters, options)` calls get `{ staticParse: false }`. Keep an explicit static-parse choice if you want v5's static collection.

## Benchmarks

Use direct `bench` calls with inline, zero-argument callbacks or references to unchanged local functions. You can use dynamic names; the migration captures them once during registration. It preserves the workload callback and runs it through the v5 `bench` fixture inside a test. Simple `bench.skip`, `bench.only`, and `bench.todo` calls become the corresponding test modifiers. Calls inside ordinary `describe` and `suite` callbacks retain their surrounding scopes.

```ts
// Before
import { bench } from 'vitest';
bench('parse', () => JSON.parse('{"value":1}'));

// After
import { test } from 'vitest';
test('parse', async ({ bench }) => {
  await bench('parse', () => JSON.parse('{"value":1}')).run();
});
```

Keep benchmark files matched by `benchmark.include`. The `vitest bench` and `vp test bench` commands remain supported. The migration does not remove them.

You can migrate built-in `benchmark.reporters` settings (`default` and `verbose`) and literal `benchmark.outputFile` or `benchmark.outputJson` paths to top-level reporters. Existing reporter destinations take precedence over a proposed move: resolve conflicting paths, terminal reporter choices, and JSON stdout consumers by hand. Project-specific settings, config merges, and custom or dynamic reporters also need review. In v5, regular tests and benchmarks share reporters.

For a literal command such as `vitest bench --outputJson=bench.json`, the migration selects the JSON reporter and keeps the file path. The v5 JSON report contains test results with per-test benchmarks. If you consume these reports outside Vitest, update readers that expect the v4 format.

Review calls with benchmark options, imported or reassigned callbacks, callback parameters, or wrappers. Baseline `compare` settings and `--compare` flags remain blockers. Set up per-benchmark result storage and an explicit comparison inside a test. See the [Vitest benchmark migration guide](https://vitest.dev/guide/migration/#benchmarking-api-rewrite) and [benchmarking guide](https://vitest.dev/guide/benchmarking) for replacements. Use `bench.compare()` if you need a comparison table across several workloads.

## Entry points and packages

Use `vite-plus/test` for assertions and supported runner APIs. Keep coverage providers and `@vitest/ui` at the bundled runner's exact version, `5.1.2`. Keep `@vitest/web-worker` aligned when your project uses it.

| v4 import                                | v5 import or action                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| `vitest/coverage`, `vitest/reporters`    | `vite-plus/test/node`                                                       |
| `vitest/environments`, `vitest/snapshot` | `vite-plus/test/runtime`                                                    |
| `vitest/mocker`                          | `vite-plus/test/mocker`                                                     |
| `vitest/runners`, `vitest/suite`         | Review `TestRunner` and its static methods from `vite-plus/test`.           |
| Root-compatible `@vitest/expect` symbols | `vite-plus/test`; review unsupported helpers.                               |
| `@vitest/runner`                         | Migrate supported symbols to the root API and review the remaining imports. |
| `vitest/internal/module-runner`          | Redesign the integration; no public replacement exists.                     |
| `@vitest/ws-client`                      | Retain if needed; upstream no longer adds v5 features.                      |

Vite+ 1.0 removes `vite-plus/test/coverage`, `/reporters`, `/environments`, and `/snapshot`. Run `vp migrate` to rewrite these existing Vite+ imports to the same `node` or `runtime` entries shown above. Vite+ retains `vite-plus/test/mocker` for the standalone `@vitest/mocker` API. It does not provide partial runner or expect plugin shims.

## Community WebDriverIO provider

Vite+ 1.0 removes the `vite-plus/test/browser-webdriverio` exports. Use `@vitest/browser-webdriverio` and choose a provider version and framework peers that support your tests. The community maintains this package on its own release schedule.

`vp migrate` changes legacy provider imports to `@vitest/browser-webdriverio` and ensures a provider version of at least `5.0.0`. It adds `^5.0.0` when the provider is missing, upgrades older versions, and narrows ranges that still allow v4. It also updates referenced catalog entries and removes overrides that force an older provider. Versions and ranges already above this minimum stay unchanged. The migration ensures the required `webdriverio` peer is installed without upgrading an existing framework version.

For projects that use this provider, `vp migrate` adds an `@vitest/browser` override that matches the bundled Vitest version. Yarn uses `resolutions`. This prevents the provider's version range from retaining an older browser package in the lockfile.

You manage provider upgrades after this migration; Vite+ does not synchronize community releases with Vitest. Existing imports from the community package stay unchanged. For custom dependencies that the migrator cannot verify, resolve the diagnostic before retrying migration. See the [upstream package migration guide](https://vitest.dev/guide/migration/#package-migration).

Legacy Vite+ WebDriverIO `/context` imports move to `vite-plus/test/browser/context`. Keep runtime browser APIs on this shared entry; the community provider's `/context` entry contains types only.

The optional peer declaration still follows Vitest's dependency metadata. It does not provide a Vite+ export or synchronize provider releases.

## Cloudflare Workers tests

`@cloudflare/vitest-pool-workers` does not support Vitest 5. Cloudflare renamed it to `@cloudflare/vitest-plugin`, which works with the Vitest version in Vite+ from `1.4.3`. Tests that call `vi.mock()` with a factory need `1.6.1`.

`vp migrate` stops while a Vitest 4 project has the old package in its `dependencies` or `devDependencies`, or has an older plugin installed. To replace the old package, run Cloudflare's codemod once from the workspace root on a clean working tree, install dependencies, then run the migration again:

```bash
npx @cloudflare/codemods vitest:pool-workers-to-vitest-plugin
vp install
vp migrate
```

The codemod does not rename catalog entries. If the version comes from a catalog, change its entry to `'@cloudflare/vitest-plugin': ^1.6.1` before installing.

The codemod fails when one `package.json` has both packages. In that case, change any remaining imports to `@cloudflare/vitest-plugin` and remove the old package by hand.

To update an older plugin, set its version to `^1.6.1`, install dependencies, and run the migration again.

See Cloudflare's guides for [the new package](https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-to-vitest-plugin/) and, for projects older than Vitest 4, [Vitest 3 to 4](https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-from-vitest-3-to-vitest-4/).

If your tests use MSW, also read the [MSW notes in Cloudflare's changelog](https://github.com/cloudflare/workers-sdk/blob/main/packages/vitest-plugin/CHANGELOG.md#0220). If tests that use `msw/node` from MSW 2 still fail, import `setupServer` from `msw/native` instead.

## Reports and screenshots

The migration does not edit or report changes that affect only title formatting, report output, artifact paths, or dependency deprecation. It leaves regular reporter settings unchanged and does not add `stdout: true`. Removed benchmark APIs and flags still need migration so commands can run.

If you consume generated reports or artifacts outside Vitest, check these paths. Keep old ignore entries while files remain in those directories. The migration adds `.vitest/` to `.gitignore` without deleting old entries.

| Output              | v4 default                    | v5 default                                 |
| ------------------- | ----------------------------- | ------------------------------------------ |
| Attachments         | `.vitest-attachements/`       | `.vitest/attachments/`                     |
| Failure screenshots | `__screenshots__/`            | `.vitest/attachments/failure-screenshots/` |
| Blob reports        | `.vitest-reports/blob-*.json` | `.vitest/blob/blob-*.json`                 |
| HTML                | `html/index.html`             | `.vitest/index.html`                       |
| JSON                | stdout                        | `.vitest/json/output.json`                 |
| JUnit               | stdout                        | `.vitest/junit/output.xml`                 |

HTML reporter options now use `outputDir` instead of the file-valued `outputFile`. Set `outputDir` yourself if you need a custom destination. Other reporters retain `outputFile` support. See the [upstream report changes](https://vitest.dev/guide/migration/#generated-reports-and-artifacts-use-the-vitest-directory).

Copy a custom `browser.screenshotDirectory` to `browser.expect.toMatchScreenshot.screenshotDirectory`. Review reference images before moving or regenerating them; v4 could save them in an unintended location. The default reference screenshot directory remains `__screenshots__`.

## Resolve migration findings

Each Vitest v5 `BLOCK` or `REVIEW` item includes a `Docs` link. Follow the link for the relevant API change or migration rule. When network access to `vitest.dev` or `viteplus.dev` is unavailable (for example in an offline or sandboxed coding agent), read the bundled local guide at `node_modules/vite-plus/docs/guide/vitest-v5.md` instead — when that local file is present, `vp migrate` also prints a `Local guide (works offline):` line at the end of the findings report. A blocker stops dependency updates; a review item requires you to check the result but does not stop safe edits. Migration exiting `0` means edits were applied, **not** that review items were fixed.

For dynamic configs or shared files, determine the effective Vitest project settings before editing. Resolve config functions, spreads, and external inheritance, or make the compatibility changes by hand. Confirm which runner owns unimported globals in a mixed-runner project.

For parser failures or overlapping edits, keep the original file and apply the documented change by hand. Run `vp migrate` again after resolving the issue. A successful exit can still include review items; keep that report until you finish the manual changes.

## Review checklist

Use the file locations in the migration report to review these changes. Run browser and coverage suites as well as Node tests.

To register jest-dom matchers at runtime, add `import '@testing-library/jest-dom/vitest'` to a file listed in `test.setupFiles` or to each test file that uses them. The root `@testing-library/jest-dom` entry targets Jest. For type checking, include the TypeScript setup file in `tsconfig.json`. If TypeScript excludes the setup file, for example a JavaScript file with `allowJs: false`, add `@testing-library/jest-dom/vitest` to `compilerOptions.types`. This loads declarations only. Review shared Jest/Vitest configs before changing their type entries.

TypeScript also reports `TS2428` ("All declarations of `Assertion` must have identical type parameters") when `@testing-library/jest-dom` `< 8.0.0` is loaded against Vitest `5.1.x` with `skipLibCheck: false`: jest-dom `6.x` and `7.x` declare `interface Assertion<T = any>` while Vitest 5 declares `interface Assertion<R extends void | Promise<void> = void, T = unknown>`. This happens in Node-only projects (through `@testing-library/jest-dom/vitest` in `compilerOptions.types` or a `.ts` setup file) and inside `node_modules/vitest` and `node_modules/@vitest/browser` `.d.ts` files, so import ordering alone does not fix it.

Every jest-dom version, including `8.0.0`, also conflicts with `@vitest/browser`, which declares its own version of the jest-dom matchers on `Assertion`. The signatures of `toContainElement`, `toHaveClass`, `toHaveDisplayValue`, `toHaveStyle`, and `toHaveTextContent` differ. Type-checking a `vite.config.ts` that imports `defineConfig` from `vite-plus` loads the browser types, even in a project without browser tests. Run `tsc --noEmit --listFiles` to see whether your project loads `@vitest/browser/matchers.d.ts`. The conflict has two effects:

- With `skipLibCheck: false`, TypeScript reports `TS2320` ("Interface `Assertion<R, T>` cannot simultaneously extend types") in a Vitest `.d.ts` file.
- TypeScript uses the signatures it loads first. If the browser types come first, it rejects `toHaveTextContent(/pattern/)` and CSS custom properties in `toHaveStyle()`, even with `skipLibCheck: true`.

Remedies, in order:

1. **Upgrade `@testing-library/jest-dom` to `8.0.0` or later** to remove its `TS2428` errors (`peerDependencies.vitest: ">=5 <6"`, so upgrade Vitest first or let `vp migrate` upgrade Vitest before installing jest-dom 8 — installing jest-dom 8 into a Vitest 4 project fails npm peer resolution with `ERESOLVE`). Keep the runtime import and the matcher declarations described above.
2. **If `tsc --noEmit` still reports `TS2428`/`TS2320` from `.d.ts` files** (the `@vitest/browser` conflict above, or a custom `interface Assertion<...>` augmentation whose type-parameter defaults differ from another merged `Assertion` declaration), set `compilerOptions.skipLibCheck: true` and verify matcher types through `.ts` source or test files (TypeScript never skips `.ts` files under `skipLibCheck`, only `.d.ts`). Use `expectTypeOf(result).toEqualTypeOf<void>()` from `vite-plus/test` to check a synchronous matcher result. This rejects `any`. Use `// @ts-expect-error` on calls with wrong argument types.
3. **If TypeScript rejects valid jest-dom calls in Node tests**, load the jest-dom types before the browser types. If the project type-checks only Node tests, list the setup file in `files`, which TypeScript loads before `include`:

   ```json [tsconfig.json]
   {
     "files": ["test/setup.ts"],
     "include": ["**/*"]
   }
   ```

   An entry in `compilerOptions.types` does not change the order, because TypeScript loads it after the project files.

   If the package also has browser tests, check them with a separate `tsconfig` file that leaves out the jest-dom setup file. In a shared project, loading jest-dom first rejects valid browser assertions, such as `toHaveTextContent()` without arguments or a locator in `toContainElement()`. It also accepts `toHaveTextContent(/pattern/)`, which the browser matcher does not support.

**Custom matcher generics (`assertion-types`).** Vitest 5 interfaces are `Assertion<R extends void | Promise<void> = void, T = unknown>` and `Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>`: **return type `R` first, received type `T` second**. Synchronous matchers return `R`. A matcher that always runs asynchronously returns `Promise<void>`, even when called directly on `expect(value)`. Both parameters have defaults. Use `Matchers<R>` when the methods do not need `T`, or `Matchers` when all methods return `Promise<void>`. The example below shows the full signature.

```ts
// Before (Vitest 4)
import 'vitest';
declare module 'vitest' {
  interface Assertion<T = any> {
    toBeWithinRange(floor: number, ceiling: number): T;
  }
}

// After (Vitest 5)
import 'vite-plus/test';
declare module 'vite-plus/test' {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
    toBeWithinRange(floor: number, ceiling: number): R;
  }
}
```

`vp migrate` changes the import and the module name, but you must update the interfaces yourself. [`declare module 'vitest'` stays](./migrate-rules.md#declarations-that-tests-still-use) if tests still use the `vitest` types. Its package then needs a [direct `vitest` dependency](./migrate-rules.md#when-vitest-is-directly-required) at Vite+'s exact bundled version.

When a `vite.config.*` has a `lint` block, `vite-plus/vitest-matcher-types` checks these declarations by default and reports legacy Jest namespaces, wrong generic shapes, and matcher methods that return the received type instead of the result type. This supplements ordinary `tsc --noEmit`, which can accept a discarded `unknown` matcher result. See [the lint guide](/guide/lint#vitest-custom-matcher-types) for the opt-out and compatibility-package behavior.

**Globals types.** When tests use globals (`test.globals: true`), replace `'vitest/globals'` in `tsconfig.json` `compilerOptions.types` with `'vite-plus/test/globals'` (exported by `vite-plus` as `dist/test/globals.d.ts`). `vp migrate` keeps `declare module 'vitest'` for tests that use the globals from this entry, so change the declaration to `vite-plus/test` too and import `vite-plus/test` in its file. Keeping `'vitest/globals'` requires a direct `vitest` dependency at the bundled version.

| Area                  | Required review                                                                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Test selection        | Full names use `>` separators. Check name filters that span suite boundaries; plain single-segment filters do not need review.                                                                     |
| Hoisted mocks         | Move nested `vi.mock`, `vi.unmock`, and `vi.hoisted` calls to the top level after checking captured variables.                                                                                     |
| Browser automocks     | Factory-free mocks retain mock defaults. Choose `{ spy: true }` if you need real implementations.                                                                                                  |
| Constructor mocks     | Check prototypes, methods, and `instanceof` for `vi.fn`, `vi.spyOn`, and `mockImplementation`.                                                                                                     |
| Benchmarks            | Review benchmark calls that the migration could not convert, comparison groups, and removed reporting options. Keep supported options such as `benchmark.enabled` and `benchmark.include`.         |
| Async assertions      | Await or return `resolves`, `rejects`, file snapshots, polls, browser assertions, and callbacks that contain them. Review `expect.poll` timeouts without increasing them to hide failures.         |
| Matcher types         | Update old `Assertion<T>`, `Matchers<T>`, and `jest.Matchers` declarations to `<R, T>` (return `R` first, received `T` second; prefer `Matchers<R, T>` to avoid default-type `TS2428` mismatches). |
| Browser commands      | Accept `SerializedLocator` objects instead of selector strings.                                                                                                                                    |
| Browser UI            | Use Vitest's printed URLs, including UI tokens and orchestrator `sessionId`. Check headed/headless screenshots at fixed viewports.                                                                 |
| Project configuration | Check dynamic projects, root-config merges, nested projects, and hooks that assume one server or config execution per project.                                                                     |
| Test collection       | Review dynamic command wrappers and programmatic `collect()` calls whose static-parse options need manual edits.                                                                                   |
| Coverage              | Compare v4/v5 resolved file sets for configured `coverage.include` and `coverage.exclude`. Relative-path matching can change the measured set.                                                     |
| Worker IDs            | Review arithmetic and indexing based on `VITEST_POOL_ID` or `VITEST_WORKER_ID`; IDs start at 1.                                                                                                    |
| Custom environments   | Restore `populateGlobal().originals` entries with `Object.defineProperty`; the map contains descriptors.                                                                                           |
| DOM globals           | Check assignments in jsdom/happy-dom tests; global assignments also update the window.                                                                                                             |
| Temporal              | Review scopes that use Temporal and `vi.setSystemTime()`. `toNotFake` does not preserve behavior without fake timers.                                                                              |
| Removed APIs          | Replace unsupported runner and internal imports before updating packages. Type-only references still require review and type checks.                                                               |

## Run below a config directory

Vitest v5 no longer searches parent directories for a config. From a subdirectory, pass both the parent config and the intended test directory:

```bash
vp test --config ../vite.config.ts --dir .
```

See the [upstream Vitest 5 migration guide](https://vitest.dev/guide/migration/) for API examples and the new benchmark design.
