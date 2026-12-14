# create_yarn_hooks_fresh_clone

## `VP_PACKAGE_MANAGER=yarn@4.18.1 vp create vite:application --directory app --no-interactive --git --no-agent --no-editor -- --template vanilla`


## `cd app && git add -A`


## `cd app && git -c commit.gpgsign=false -c core.hooksPath=.git/hooks commit --quiet -m 'Initial scaffold'`


## `git clone --quiet app fresh-clone`


## `cd fresh-clone && vp install --frozen-lockfile`


## `cd fresh-clone && git config --local --get core.hooksPath`

```
.vite-hooks/_
```
