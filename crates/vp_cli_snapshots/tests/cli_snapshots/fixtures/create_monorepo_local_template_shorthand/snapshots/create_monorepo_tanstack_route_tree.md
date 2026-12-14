# create_monorepo_tanstack_route_tree

## `vp create starter --no-interactive --no-agent --no-editor --no-hooks`


## `vpt print-file vite.config.ts`

The root config keeps the shared lint exclusions and adds the app's route tree.

```
const shared = { ignorePatterns: ["vendor/**"] };

export default {
  create: {
    templates: [
      { name: "starter", description: "TanStack app", template: "./packages/starter-template" },
    ],
  },
  fmt: { ignorePatterns: ["packages/web/src/routeTree.gen.ts"] },
  lint: {
    ignorePatterns: [...(shared.ignorePatterns ?? []), "packages/web/src/routeTree.gen.ts"],
    rules: { "unicorn/no-abusive-eslint-disable": "error" },
  },
};
```

## `vpt write-file packages/web/src/routeTree.gen.ts '/* eslint-disable */
export const route = '\''/'\''
'`


## `vp check vite.config.ts packages/web`

The root config is formatted and both tools skip the regenerated file.

```
pass: All 2 files are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```
