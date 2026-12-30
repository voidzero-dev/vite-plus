# vpx_script_compile_cache_options

Some Node.js options before a path turn the cache off.

## `vpt mkdir node_modules`

```
```

## `vpx --no-warnings ./main.ts`

Most options keep it on

```
compile cache: node_modules/.cache/oxc-node
```

## `vpx --experimental-test-coverage --test-coverage-include=pick.ts --test-coverage-branches=60 --test-reporter=dot ./pick.test.ts`

Without --test, the test runner collects coverage in the process of the test file

```
.
```

## `vpx --experimental-test-coverage --test-coverage-include=pick.ts --test-coverage-branches=60 --test-reporter=dot ./pick.test.ts`

A function from the cache has less detail, and the branch coverage would be 50%

```
.
```

## `vpx --experimental-config-file=coverage.json ./pick.test.ts`

The same with the options in a config file

```
.
```

## `vpx --experimental-config-file=coverage.json ./pick.test.ts`

```
.
```

## `vpt write-file other/node_modules/.cache/oxc-node/2020-01/entry `

```
```

## `vpx --eval console.log(process.argv[1]) ./other/missing.ts`

After --eval code, a path is an argument, so the cache of its project stays as it is

```
./other/missing.ts
```

## `vpt list-dir other/node_modules/.cache/oxc-node`

```
2020-01
```
