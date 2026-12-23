# Global Packages

Global package operations require the [global CLI](/guide/global-cli). Use `-g` to manage tools independently of a project's dependencies:

```bash
vp install -g typescript
vp install -g --node 22 typescript
vp uninstall -g typescript
vp update -g
vp list -g
vp outdated -g
```

## Storage and Node.js

Vite+ stores global packages in `packages/` under its resolved data directory, not in the underlying package manager's global installation directory.

Global packages belong to no project, so Vite+ ignores the Node.js version that the current project declares. `vp install -g`, `vp add -g`, `vp update -g`, and `vp outdated -g` use the first of these versions:

1. `--node`, which only `install` and `add` accept
2. The version set with `vp env use`
3. The version set with `vp env default`
4. The latest LTS

`vp link` uses native package-manager links. It does not modify Vite+'s global package store, and those links do not appear in `vp list -g`.

## Reinstalling Packages

When you repeat `vp install -g` or `vp add -g`, Vite+ checks the registry for the version selected by a package name, tag, or range. It can compare an exact version such as `typescript@5.7.3` with the installed version without a registry lookup.

If the registry, package version, Node.js version, and script settings (including `--ignore-scripts`) match, Vite+ keeps the installed dependencies and skips lifecycle scripts. It still records your latest version specification for `vp update -g`.

If you set a release cutoff with `before` or `min-release-age`, or enable `engine-strict`, Vite+ runs npm on every install. This lets npm enforce those settings even for an exact version.

Vite+ always reinstalls local packages. It also retries a registry install if a command, shim, or recognized native package for your platform is missing. Older installations that lack the script setting require one reinstall.

To reinstall the same version and resolve its dependencies again, use `--force`. If another managed package owns a conflicting command, `--force` also removes that package.

```bash
vp install -g --force typescript@5.7.3
```

## Updating Packages

Updates preserve the version specification recorded at installation. A package installed with `some-pkg@nightly` updates to the newest version of that tag. A version range stays within the range.

```bash
vp update -g some-pkg
vp update -g some-pkg@latest
vp update -g --latest
```

With --latest, future updates follow the latest tag instead of the original tag or version range.

`vp update -g` skips a package that you installed from a local folder, a tarball, Git, or a URL, and `vp outdated -g` does not list it. To update such a package, pass its source again:

```bash
vp update -g ./my-tool
```

An update without `--latest` or a version specification installs the release that the recorded tag or range resolves to. If that release is deprecated or its `engines.node` excludes the Node.js version the update uses, the update installs the newest release above the installed version, up to the resolved one, that has neither problem. When no such release exists, the installed version stays, and a warning gives the reason. `--latest` and an explicit version specification install the release that the request resolves to, with a warning when it is deprecated or its `engines.node` excludes that Node.js version.
