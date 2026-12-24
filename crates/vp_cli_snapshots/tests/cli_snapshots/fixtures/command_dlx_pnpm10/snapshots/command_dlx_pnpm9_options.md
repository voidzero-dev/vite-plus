# command_dlx_pnpm9_options

pnpm before 10.14 does not read options after `dlx`, so vp puts them before it.

## `vpt json-edit package.json packageManager pnpm@9.15.9`


## `vp dlx -s vp-test-echo hello --flag`

should run vp-test-echo and pass its flags through

```
hello --flag
```

## `vp dlx -s -p vp-test-echo -p vp-test-upper vp-test-echo hello`

should run with multiple packages

```
hello
```

## `vp dlx -s -p vp-test-echo -p vp-test-upper -c 'echo hello-from-shell | vp-test-echo | vp-test-upper'`

should run shell mode command

```
HELLO-FROM-SHELL
```
