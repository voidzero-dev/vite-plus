# command_outdated_bun

## `vp install`

should install packages first

```
VITE+ - The Unified Toolchain for the Web

bun install <version> (<hash>)

 test-vite-plus-top-package@1.0.0 (<version> available)
 test-vite-plus-other-optional@1.0.0 (<version> available)
 testnpm2@1.0.0 (<version> available)

4 packages installed [<duration>]
```

## `vp outdated testnpm2`

should show outdated package

```
bun outdated <version> (<hash>)
┌──────────┬─────────┬────────┬────────┐
│ Package  │ Current │ Update │ Latest │
├──────────┼─────────┼────────┼────────┤
│ testnpm2 │ 1.0.0   │ 1.0.0  │ 1.0.1  │
└──────────┴─────────┴────────┴────────┘
```

## `vp outdated -r`

should support recursive output

```
bun outdated <version> (<hash>)
┌──────────────────────────────────────────┬─────────┬────────┬────────┬──────────────────────┐
│ Package                                  │ Current │ Update │ Latest │ Workspace            │
├──────────────────────────────────────────┼─────────┼────────┼────────┼──────────────────────┤
│ testnpm2                                 │ 1.0.0   │ 1.0.0  │ 1.0.1  │ command-outdated-bun │
├──────────────────────────────────────────┼─────────┼────────┼────────┼──────────────────────┤
│ test-vite-plus-top-package (dev)         │ 1.0.0   │ 1.0.0  │ 1.1.0  │ command-outdated-bun │
├──────────────────────────────────────────┼─────────┼────────┼────────┼──────────────────────┤
│ test-vite-plus-other-optional (optional) │ 1.0.0   │ 1.0.0  │ 1.1.0  │ command-outdated-bun │
└──────────────────────────────────────────┴─────────┴────────┴────────┴──────────────────────┘
```
