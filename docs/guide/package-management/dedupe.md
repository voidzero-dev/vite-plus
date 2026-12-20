# vp dedupe

Reduce duplicate dependency entries using the selected package manager.

```bash
vp dedupe
vp dedupe --check
vp dedupe --lockfile-only
vp dedupe --offline --ignore-scripts
```

## Options

| Option             | Description                                            | Notes                                         |
| ------------------ | ------------------------------------------------------ | --------------------------------------------- |
| `--check`          | Check if deduplication would make changes.             |                                               |
| `--lockfile-only`  | Update the lockfile without installing dependencies.   | With `--check`, the lockfile stays unchanged. |
| `--prefer-offline` | Use cached packages when available.                    | Fetch missing packages from the registry.     |
| `--offline`        | Only use packages already in the cache.                | Takes precedence over `--prefer-offline`.     |
| `--ignore-scripts` | Do not run lifecycle scripts.                          |                                               |
| `--silent`         | Suppress Vite+ output and request native quiet output. |                                               |

## Compatibility

- **npm:** `npm dedupe`. `--lockfile-only` maps to `--package-lock-only`. Vite+ rejects `--check` with `--lockfile-only` because npm skips the dependency tree comparison. It also rejects `--check` with `--silent` because npm reports changes only in its output, not in its exit code.
- **pnpm:** `pnpm dedupe`.
- **Yarn Classic:** Fallback: `yarn install`.
- **Yarn Modern:** `yarn dedupe`. `--ignore-scripts` maps to `--mode skip-build`. `--lockfile-only` maps to `--mode update-lockfile` and takes precedence when both options are set.
- **Bun:** 1.4 or later: `bun dedupe`. Earlier versions use `bun install` as a fallback.

| Option             | npm        | pnpm          | Yarn Classic | Yarn Modern | Bun            | Notes |
| ------------------ | ---------- | ------------- | ------------ | ----------- | -------------- | ----- |
| `--check`          | Yes        | Yes           | No           | Yes         | 1.4 or later   |       |
| `--lockfile-only`  | 8 or later | 8.14 or later | No           | 3 or later  | 1.4 or later   |       |
| `--prefer-offline` | Yes        | 8.14 or later | Yes          | No          | 1.4.1 or later |       |
| `--offline`        | Yes        | 8.14 or later | Yes          | No          | 1.4.1 or later |       |
| `--ignore-scripts` | Yes        | 8.8 or later  | Yes          | 3 or later  | Yes            |       |
| `--silent`         | Yes        | Yes           | Yes          | No          | Yes            |       |

Vite+ rejects unsupported options before running the package manager, including when it would otherwise fall back to `install`.

When you pass both `--offline` and `--prefer-offline` to Vite+, it forwards only `--offline` to Yarn Classic. If `.yarnrc` enables `prefer-offline`, Yarn may still fetch missing packages from the registry.

## Native Options

For native options, see [npm dedupe](https://docs.npmjs.com/cli/v11/commands/npm-dedupe), [pnpm dedupe](https://pnpm.io/cli/dedupe), [Yarn dedupe](https://yarnpkg.com/cli/dedupe), [Yarn Classic install](https://classic.yarnpkg.com/en/docs/cli/install), and [Bun dedupe](https://bun.com/docs/pm/cli/dedupe). For the Bun fallback, see [Bun install](https://bun.com/docs/pm/cli/install). To pass these options through Vite+, see [Native Arguments](./#native-arguments).
