# create_install_failure

npm does not support the `workspace:` protocol of the root dependency, so the install at the workspace root fails. `vp create` skips the format step, reports the failure, and exits with code 1. The retry runs from the workspace root with the format targets of `vp create`.

## `vp create vite:generator --no-interactive --directory tools/my-generator`

**Exit code:** 1

```
●
■ npm error code EUNSUPPORTEDPROTOCOL
  npm error Unsupported URL Type "workspace:": workspace:*
  npm error A complete log of this run can be found in: <workspace>/.npm-cache/_logs/<timestamp>-debug-0.log

● You may need to run "vp install" manually in <workspace>
◇ Scaffolded tools/my-generator with generator scaffold
• Node <version>  npm <version>
✗ Dependencies were not installed (exit code 1)
→ Next: vp install && vp fmt tools/my-generator vite.config.ts
```

## `vpt print-file vite.config.ts`

The format step did not run: the root config keeps the JSON style of the generator registration.

```
export default { create: { templates: [{"name":"my-generator","description":"A starter for creating a Vite+ code generator.","template":"./tools/my-generator"}] },};
```
