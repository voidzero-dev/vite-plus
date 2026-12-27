# create_org_system_npm

The project runs on Node.js 22.23.4, which bundles npm 10.9.9. The system npm is 11.19.1.

## `vp env default 22.23.4`


## `vp env install 24.22.1`


## `vp env off npm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp create @your-org:demo --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks --directory my-app`

The system npm installs the new project.

```
◇ Scaffolded my-app
• Node <version>  npm <version>
✓ Dependencies installed in <duration>
→ Next: cd my-app && vp run
```

## `vpt grep-file my-app/package.json 11.19.1`

The project declares the version of that npm.

```
my-app/package.json: found "11.19.1"
```

## `cd my-app && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp install --silent`

A later install uses the same npm, which accepts the declared version.

```
```
