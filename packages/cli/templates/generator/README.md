# Vite+ Code Generator Starter

A starter for creating a Vite+ code generator.

## Usage

From monorepo root:

```bash
# run and select the generator
vp create
```

For automation, provide the directory and every required template option:

```bash
vp create <generator-name> --no-interactive -- --directory new-package --name new-package
```

Vite+ sets `VP_CREATE_INTERACTIVE=0` for non-interactive local Bingo generators.
This starter then validates the arguments and runs Bingo's programmatic API.
Missing options and existing directories fail before any files are generated.
To update an existing project, see [Re-apply to an Existing Project](#re-apply-to-an-existing-project).
Existing generators are copied project files and are not updated by upgrading Vite+.
To adopt this behavior, update their entrypoint to match this starter.
Direct invocation uses the interactive CLI unless this variable is set to `0`.
`--mode transition` always uses Bingo's programmatic API.
When adding template options, also add their CLI types in `bin/index.ts`.
Options that only `prepare()` fills, such as `packageJson`, need no CLI type.

## Re-apply to an Existing Project

After you change the template, re-apply it to a project that it created:

```bash
vp create <generator-name> --transition --directory packages/my-package
```

`vp create` runs this generator with `--mode transition` in the target directory.
The starter infers options with `prepare()` in `src/template.ts` and writes the files that `produce()` returns.
`bin/index.ts` reads only the files in `EXISTING_FILES` from the target, so add each file that `prepare()` reads to that list.
`produce()` keeps the existing `package.json` fields and sets only the fields that the template owns.
Files that only `setup()` returns, such as `src/index.ts`, stay unchanged.
Pass options that `prepare()` cannot infer after `--`.

To share the generator through npm, publish it with a JavaScript `bin`, because Node.js does not strip types under `node_modules`:

1. Build the bin with `vp pack bin/index.ts`. It writes `dist/index.mjs` and keeps the dependencies external.
2. In `package.json`, set `"bin"` to `"./dist/index.mjs"` and `"files"` to `["dist"]`, and remove `"private": true`.
3. Publish the package.

`vp create` then runs `dist/index.mjs` in this workspace too, so run `vp pack bin/index.ts` again after each change.
A project that installs the generator re-applies it by package name, at the version in its lockfile:

```bash
vp create @your-org/generator --transition
```

## Development

```bash
# Edit the template
code src/template.ts

# Test the generator CLI
vp run dev

# Run tests
vp run test
```

## Customization

Edit `src/template.ts` to customize:

- Options schema (using Zod)
- `produce()`: files that every run writes, including `--transition`
- `setup()`: starting files that only a new project gets
- `prepare()`: option values inferred from an existing project, such as the existing `package.json` that `produce()` merges into
- Scripts and suggestions

More information about the [Bingo Templates](https://create.bingo/) can be found [here](https://create.bingo/build/concepts/creations).
