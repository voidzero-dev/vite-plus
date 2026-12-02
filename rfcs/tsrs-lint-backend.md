# RFC: Replace tsgolint with tsrs-lint

Status: Proposed for the next release.

## User experience

Upgrading `vite-plus` makes tsrs the default backend for type-aware linting and
type checking in `vp lint` and `vp check`. Projects with these checks enabled
can benefit from tsrs performance improvements without additional setup.
Users keep their existing commands and configuration; no separate `tsrs`
installation is required.

## Design

Oxlint remains the linter frontend. The local `vite-plus` package bundles
`tsrs-lint` and selects it through the shared
[`resolve-lint.ts`](../packages/cli/src/resolve-lint.ts) resolver. Version output
and toolchain metadata identify `tsrs`.

## Dependency changes

| Dependency                | Before                                      | After                              |
| ------------------------- | ------------------------------------------- | ---------------------------------- |
| Linter frontend           | `oxlint`                                    | Unchanged                          |
| Production backend        | `oxlint-tsgolint@7.0.2007`                  | `tsrs@7.1.0-beta.tsrs2`            |
| Backend platform packages | `@oxlint-tsgolint/*`: six optional packages | `@tsrs/*`: eight optional packages |

Development and production installs both use tsrs.
The project's `typescript` dependency and standalone `tsc` tasks are unchanged.

## Compatibility and release considerations

- tsrs targets TypeScript `7.1.0-beta`, so compiler diagnostics can change.
- With `lint.options.typeCheck` enabled, tsrs reports compiler diagnostics only
  for files selected by Oxlint, including its paths and ignore patterns.
  This matches tsgolint; other program files still provide type information.
- tsrs provides native packages for all Vite+ targets, including Windows ARM64.
  The same backend runs on every supported platform.
- Early tsrs releases required a pnpm trust exception because the bootstrap
  release had a higher trust level. Starting with `7.1.0-beta.tsrs7`, tsrs
  uses staged publishing and satisfies `trustPolicy: no-downgrade`.
  See the [upstream publishing change](https://github.com/oxc-project/tsrs/pull/1151).
