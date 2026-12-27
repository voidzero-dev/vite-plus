# create_keep_existing_vite_config_references

## `vpt write-file oxc-repo/vite.config.mts 'export default { define: { __CONFIG__: '\''"existing"'\'' }, lint: {}, fmt: { singleQuote: true } };
'`


## `cd oxc-repo && vp create @your-org:oxc-config --no-interactive --no-agent --no-editor --no-git --no-hooks --directory . --keep-existing`

the existing vite.config.mts stays in use

```
● Using package name: oxc-repo
▲ Kept your vite.config.mts. The template's Vite config is saved as vite.config.template.ts, which Vite does not load. Copy the settings that you need, then delete it
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt rm oxc-repo/vite.config.template.ts`

the output tells the user to delete this file

```
```

## `cd oxc-repo && vp run lint`

`-c` names the existing config

```
$ vp lint -c vite.config.mts src ⊘ cache disabled
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `cd oxc-repo && vp run format`

`--config=` names the existing config

```
$ vp fmt --config=./vite.config.mts --check src ⊘ cache disabled
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```

## `cd oxc-repo && vp test run`

vitest.config.ts imports the existing config

```

 RUN  <version> <workspace>/oxc-repo

 ✓ src/mode.test.ts (1 test) <duration>
   ✓ uses the existing Vite config <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```
