# Staged Config

`vp staged` reads staged-file rules from the `staged` block in `vite.config.ts`. See the [Commit Hooks](/guide/commit-hooks).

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
