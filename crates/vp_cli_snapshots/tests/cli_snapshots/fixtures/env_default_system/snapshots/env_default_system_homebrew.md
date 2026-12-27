# env_default_system_homebrew

Homebrew keeps npm outside the directory of Node.js. `vp env current` must report the npm that runs.

## `cd pinned && node ../setup-homebrew.cjs`


## `vp env default system`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/homebrew/bin${PATH_SEPARATOR}${PATH} vp env current npm --json`

```
{
  "package_manager": {
    "name": "npm",
    "version": "<version>",
    "source": "Node.js bundled npm",
    "bin_paths": {
      "npm": "<workspace>/homebrew/Cellar/node/<version>/bin/npm",
      "npx": "<workspace>/homebrew/Cellar/node/<version>/bin/npx"
    },
    "installed": true,
    "mode": "managed"
  }
}
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/homebrew/bin${PATH_SEPARATOR}${PATH} node report-npm.cjs`

```
npm is the npm of Homebrew: true
vp env current shows the version of that npm: true
```
