# Staged Config

`vp staged` reads staged-file rules exclusively from the `staged` block in `vite.config.ts`; standalone `.lintstagedrc*` and `lint-staged.config.*` files are ignored. See the [Commit Hooks](/guide/commit-hooks).

In a monorepo, `vp staged` uses the nearest `vite.config.ts` that defines `staged`, from the current directory up to the workspace root, and runs the tasks from the directory of that config, or from `--cwd` when given. A package without its own `staged` block therefore uses the root rules, as the commit hook does.

Declare rules directly or return them from a config function. Both config and task functions can be asynchronous. Vite plugin hooks cannot add or override tasks. If only a plugin provides rules, `vp staged` reports a missing `staged` block and exits with code `1`.

## Example

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  staged: {
    '*': 'vp check --fix',
  },
});
```

Use per-extension globs and command arrays to run different tools by file type (`vp fmt` writes formatted files in place by default, so no `--write` flag is needed):

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  staged: {
    '*.{ts,js}': [
      'vp lint --fix --no-error-on-unmatched-pattern',
      'vp fmt --no-error-on-unmatched-pattern',
    ],
    '*.{json,md}': 'vp fmt --no-error-on-unmatched-pattern',
  },
});
```

`vp lint` and `vp fmt` fail if they ignore every staged file passed to them, such as `vp fmt` when `package-lock.json` is the only matching file. Add `--no-error-on-unmatched-pattern` to both to prevent this. `vp check --fix` doesn't need it. With this option, a rule also passes without a check if the tool doesn't support the file type, so use another tool for such files.
