# vpx_downloads_if_nobody_can_answer

## `vpx -s vp-test-echo hello`

Without a terminal

```
hello
```

## `CI=true vpx -s vp-test-echo hello`

CI can have a terminal, but nobody answers there

```
hello
```

## `vpx -y -s vp-test-echo hello`

--yes answers in advance

```
hello
```
