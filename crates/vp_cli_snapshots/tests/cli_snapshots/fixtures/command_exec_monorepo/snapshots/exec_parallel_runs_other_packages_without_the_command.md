# exec_parallel_runs_other_packages_without_the_command

## `vpt write-file packages/lib-c/node_modules/.bin/helper '#'\!'/bin/sh
sleep 0.5
'`


## `vpt write-file packages/app-b/node_modules/.bin/helper '#'\!'/bin/sh
sleep 0.5
'`


## `vpt chmod +x packages/lib-c/node_modules/.bin/helper`


## `vpt chmod +x packages/app-b/node_modules/.bin/helper`


## `vp exec --filter ./packages/* --parallel --report-summary -- helper`

app-a does not have the command, but the other packages run

**Exit code:** 1

```
lib-c$ helper
error: app-a: Cannot find binary path for command 'helper'
app-b$ helper
```

## `node -p 'const s = require('\''./vp-exec-summary.json'\'').executionStatus; Object.keys(s).map((name) => `${name}: ${s[name].status}`).join('\''\n'\'')'`

```
app-a: failed
app-b: passed
lib-c: passed
```
