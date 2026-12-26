# pnpm_script_arguments_do_not_select_project

app pins pnpm 12.28.0 and out pins pnpm 12.7.0. The arguments of a script in app do not select the pnpm of out.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0`


## `vpt cp -r pnpm-installs/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0/$VPT_REGISTRY_KEY`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0/$VPT_REGISTRY_KEY`


## `cd app && pnpm build --dir ../out`

build is a script of app, so --dir is an argument of the script and the pin of app selects pnpm

```
pnpm@12.28.0 build --dir ../out
```

## `cd app && pnpm run build --dir ../out`

pnpm run does the same

```
pnpm@12.28.0 run build --dir ../out
```

## `cd app && pnpm --dir ../out build`

before the script name, --dir is an option of pnpm and selects the pin of out

```
pnpm@12.7.0 --dir ../out build
```

## `cd app && pnpm install --dir ../out`

install is a command of pnpm, so pnpm reads the option after it

```
pnpm@12.7.0 install --dir ../out
```
