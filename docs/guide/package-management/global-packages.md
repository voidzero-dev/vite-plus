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

## Storage, Node.js, and npm

Vite+ stores global packages in `packages/` under its resolved data directory, not in the underlying package manager's global installation directory.

Global packages belong to no project, so Vite+ ignores the Node.js and npm versions that the current project declares. `vp install -g`, `vp add -g`, `vp update -g`, and `vp outdated -g` use the first of these Node.js versions:

1. `--node`, which only `install` and `add` accept
2. The version set with `vp env use`
3. The version set with `vp env default`, except `system`
4. The latest LTS

These commands run npm to look up and install packages. They use the first of these npm versions:

1. The version set with `vp env use`, such as `vp env use npm@11`
2. The version set with `vp env default`, such as `vp env default npm@12`
3. The version bundled with the selected Node.js

Both orders also apply after `vp env off`: global packages never use the Node.js or npm on `PATH`.

npm 12 does not support Node.js 18. To install a package on an old Node.js version, select an npm that supports it:

```bash
VP_NPM_VERSION=10 vp install -g --node 18 some-pkg
```

`vp link` uses native package-manager links. It does not modify Vite+'s global package store, and those links do not appear in `vp list -g`.

## Reinstalling Packages

When you repeat `vp install -g` or `vp add -g`, Vite+ checks the registry for the version selected by a package name, tag, or range. It can compare an exact version such as `typescript@5.7.3` with the installed version without a registry lookup.

If the registry, package version, Node.js version, and script settings (including `--ignore-scripts`) match, Vite+ keeps the installed dependencies and skips lifecycle scripts. It still records your latest version specification for `vp update -g`.

If you set a release cutoff with `before` or `min-release-age`, or enable `engine-strict`, Vite+ runs npm on every install. This lets npm enforce those settings even for an exact version. npm versions before 11.10 ignore `min-release-age`.

Vite+ always reinstalls local packages. It also retries a registry install if npm [blocked its install scripts](#install-scripts), or if a command, shim, or recognized native package for your platform is missing. Older installations that lack the script setting require one reinstall.

To reinstall the same version and resolve its dependencies again, use `--force`. If another managed package owns a conflicting command, `--force` also removes that package.

```bash
vp install -g --force typescript@5.7.3
```

## Install Scripts

npm 12 blocks the install scripts of packages that its `allow-scripts` setting does not cover. The installation or update succeeds, but a command that needs its `postinstall` script can fail. Vite+ then lists the blocked scripts in a warning. An update with npm 12 also blocks the scripts of a package that an older npm installed.

To allow the scripts, add the packages to your user `.npmrc` file:

```ini [~/.npmrc]
allow-scripts=@opencode/cli,esbuild
```

Put all packages in one list, because npm reads only the last `allow-scripts` line. The `npm_config_allow_scripts` environment variable overrides the list in `.npmrc`. For a package from a folder, tarball, Git repository, or URL, add its source, such as `my-tool@/path/to/my-tool.tgz`, instead of its name. Use the real path of a folder, without symlinks, and omit the `#ref` of a Git source.

Then repeat the `vp install -g` command. After an update, run `vp update -g` with the package name, such as `vp update -g @opencode/cli`. Without a newer version, it installs the same version again, and it keeps the recorded tag or range. For a package from a folder, tarball, Git repository, or URL, use its source instead of its name.

npm 12 also refuses to install from a Git repository or a remote URL. To allow the packages that you name on the command line, set `allow-git=root` or `allow-remote=root` in your user `.npmrc` file.

## Updating Packages

Updates preserve the version specification recorded at installation. A package installed with `some-pkg@nightly` updates to the newest version of that tag. A version range stays within the range.

```bash
vp update -g some-pkg
vp update -g some-pkg@latest
vp update -g --latest
```

With --latest, future updates follow the latest tag instead of the original tag or version range.

These commands do not update the global CLI itself. For `vite-plus`, use [`vp upgrade`](/guide/upgrade) instead of `vp install -g` or `vp update -g`.

`vp update -g` skips a package that you installed from a local folder, a tarball, Git, or a URL, and `vp outdated -g` does not list it. To update such a package, pass its source again:

```bash
vp update -g ./my-tool
```

An update without `--latest` or a version specification installs the release that the recorded tag or range resolves to. If that release is deprecated or its `engines.node` excludes the Node.js version the update uses, the update installs the newest release above the installed version, up to the resolved one, that has neither problem. When no such release exists, the installed version stays, and a warning gives the reason. `--latest` and an explicit version specification install the release that the request resolves to, with a warning when it is deprecated or its `engines.node` excludes that Node.js version.

## Packages From npm, pnpm, or Bun

You can still use `npm install -g`, `pnpm add -g`, and `bun add -g`. The package manager then stores the package in its own global directory, and the installed command runs on the Node.js version of the current project. It can fail in a project whose version it does not support.

A command from `vp install -g` always runs on the Node.js version that Vite+ installed it with. For this reason, Vite+ prints a tip about `vp install -g` before a global install with npm, pnpm, or Bun that you type in a terminal. The tip does not appear in CI or with options such as `--silent`. On macOS and Linux, it also does not appear in scripts.

For a global install of `vite-plus`, the tip names [`vp upgrade`](/guide/upgrade) instead, because this install does not update the global `vp` command. If [Homebrew](/guide/upgrade#homebrew) manages `vp`, the tip names `brew upgrade`.

## Tools That Update Themselves

Some tools update themselves with `npm install -g`. This updates npm's copy, not the one that Vite+ installed, and the command can keep running the older version. `vp env doctor` warns when it finds a newer copy in a global folder of npm.

To update the copy in Vite+, install the version from the warning with Vite+:

```bash
vp install -g some-pkg@1.2.3
```

If this version needs another Node.js version than Vite+'s, for example because Vite+ warns about `engines.node`, repeat the command with `--node`, such as `vp install -g --node 24 some-pkg@1.2.3`.

If you installed the tool from another source than the registry, with npm or with Vite+, write the source of the new version after the `@`, for example `some-pkg@./some-pkg-1.2.3.tgz` or `some-pkg@github:user/some-pkg`.

`vp update -g` then keeps this version.
