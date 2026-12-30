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

## Check the whole project after a config change

`vp staged` passes only the staged files to your commands. A new lint rule in `vite.config.ts` can therefore break a file that you did not stage, and the commit still passes. To catch this, add a function after `vp check --fix`:

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

// A change to one of these files can affect every file in the project.
const projectWide = /(^|\/)(vite\.config\.ts|tsconfig[^/]*\.json|pnpm-lock\.yaml)$/;

export default defineConfig({
  staged: {
    '*': [
      'vp check --fix',
      (files) => (files.some((file) => projectWide.test(file)) ? 'vp check' : []),
    ],
  },
});
```

`vp staged` calls the function with the paths of the staged files before it runs any command. The files are not fixed yet at that point, so make the decision from the paths. The returned command runs after `vp check --fix` succeeds. `vp check` without paths checks the whole project. If the function returns an empty array, nothing else runs.

Adjust the pattern to your project, for example to your lockfile. Also add the files that `vite.config.ts` imports, such as a file with shared lint rules.

- Do not add `--fix` to the second command. It would also change files that you did not stage, and `vp staged` would add all changes in these files to the commit.
- The second command reads the working tree. By default, `vp staged` hides unstaged changes only in files that also have staged changes. An error in an unstaged change to any other tracked file therefore stops the commit. Run `vp staged --hide-unstaged` in the hook to hide these changes too. Untracked files are still checked.
- `vp staged` does not list deleted files, so the function does not see a deleted `tsconfig.json`. Run `vp check` in CI to cover every case.
