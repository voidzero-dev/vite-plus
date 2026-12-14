# create_monorepo_tanstack_route_tree

## `vp create starter --no-interactive --no-agent --no-editor --no-hooks -- web @tanstack/react-start`


## `vpt write-file packages/web/src/routeTree.gen.ts '/* eslint-disable */ export const route=1'`


## `vp check vite.config.ts packages/web`

Check the root config and the web app before creating another app.

```
pass: All 2 files are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vp create starter --no-interactive --no-agent --no-editor --no-hooks -- admin @tanstack/solid-start`


## `vpt print-file vite.config.ts`

Adding admin preserves the web exclusions, the single-quote setting and the shared lint exclusions.

```
const shared = { ignorePatterns: ['vendor/**'] };

export default {
  create: {
    templates: [
      { name: 'starter', description: 'TanStack app', template: './packages/tanstack-template' },
    ],
  },
  fmt: {
    ignorePatterns: ['packages/web/src/routeTree.gen.ts', 'packages/admin/src/routeTree.gen.ts'],
    singleQuote: true,
  },
  lint: {
    ignorePatterns: [
      'packages/web/src/routeTree.gen.ts',
      'packages/admin/src/routeTree.gen.ts',
      ...(shared.ignorePatterns ?? []),
    ],
    rules: { 'unicorn/no-abusive-eslint-disable': 'error' },
  },
};
```

## `vpt write-file packages/admin/src/routeTree.gen.ts '/* eslint-disable */ export const route=2'`


## `vp check vite.config.ts packages/web packages/admin`

Formatting and linting skip both generated files.

```
pass: All 3 files are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```
