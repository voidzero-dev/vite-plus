# command_dlx_npm10

## `vp dlx -s vp-test-echo hello`

should run vp-test-echo with npm exec

```
hello
```

## `vp dlx -s vp-test-echo@1.0.0 hello`

should run specific version

```
hello
```

## `npm_config_package=vp-test-upper vp dlx -s vp-test-echo@1.0.0 hello`

should ignore `npm_config_package` from an outer `npx --package`

```
hello
```

## `vp dlx -s @vp-test/cli@npm:vp-test-echo@1.0.0 hello`

npm selects the binary rather than using the scoped alias name

```
hello
```

## `vp dlx -s -p vp-test-echo -p vp-test-upper vp-test-echo hello`

should run with multiple packages

```
hello
```

## `vp dlx -s -p vp-test-echo vp-test-echo-alias hello`

should run a command whose name differs from its package

```
hello
```

## `vp dlx -s -p vp-test-echo -p vp-test-upper -c 'echo hello-from-shell | vp-test-echo | vp-test-upper'`

should run shell mode command (vp's own shell handles the pipe)

```
HELLO-FROM-SHELL
```
