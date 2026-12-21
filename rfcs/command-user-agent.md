# RFC: Report `command/create` in `VP_USER_AGENT`

## Motivation

Both `vp create vue` and `vp dlx create-vue` run the same initializer.
In the first case Vite+ also manages project setup. The initializer can
skip a duplicate install prompt and leave the final instructions to Vite+.
In the second case the initializer owns those steps.

[Issue #3589](https://github.com/voidzero-dev/vite-plus/issues/3589) asks
for a way to tell the two cases apart. Previously, the initializer received
`VP_USER_AGENT=vp/<version>` in both cases. The package manager can also
replace `npm_config_user_agent` and report `npm_command=dlx` in both cases.

## Design

Reserve the space-separated field `command/<name>` in `VP_USER_AGENT`.
Only `vp create` adds a field for now. It sets `command/create` for
the templates and generators it runs. All other commands keep the
existing `vp/<version>` value.

| Invocation          | Value seen by the initializer |
| ------------------- | ----------------------------- |
| `vp create vue`     | `vp/1.11.1 command/create`    |
| `vp dlx create-vue` | `vp/1.11.1`                   |

The first field identifies the CLI that runs the command. When the global
CLI delegates to a project installation, the local CLI reports its own
version. The field contains no arguments, package names or paths. This
change leaves `npm_config_user_agent` and HTTP request headers unchanged.

### Delegation and inheritance

Each new `vp`, `vpr` or `vpx` invocation resets `VP_USER_AGENT` to
`vp/<version>`. The JavaScript CLI adds `command/create` when it handles
`vp create`. Local generators inherit that value. For remote templates,
the launcher passes a private flag to its own `dlx` entry point. The
entry point consumes the flag and restores `command/create` before it
runs the template. An explicit `vp dlx` receives no such flag.

### Limits of the signal

`command/create` means the nearest explicit `vp` invocation in the chain
that launched this process was `vp create`.

- If a wrapper initializer starts another initializer with `vp dlx`,
  the inner initializer sees only `vp/<version>`. With `npx` or `pnpm dlx`,
  the inner initializer inherits `command/create`.
- A process can outlive the template. For example, an editor that the
  template opens can pass `command/create` to its terminals. A new `vp`
  invocation resets the value for its own children.

### Reading the value

Read the first field for the product and version. Match a whole field
when testing for a command, and ignore unknown fields.

```js
const fromCreate = process.env.VP_USER_AGENT?.split(' ').includes('command/create') ?? false;
```

Older versions only report the product and version. If the field is
absent, keep the initializer's usual defaults. Explicit user choices
take precedence. The field describes how the tool was launched. It cannot
guarantee that a later installation will run or succeed.

## Prior art and alternatives

[npm](https://docs.npmjs.com/cli/v11/using-npm/config/#user-agent) includes
execution context such as `workspaces/false` in its user agent.
[AWS CLI](https://github.com/aws/aws-cli/blob/2.15.0/tests/unit/customizations/test_commands.py#L213-L222)
uses `command/s3.cp` for `aws s3 cp`. Vite+ exposes the field locally
through the environment.

A dedicated `VP_CREATE` would solve the initializer case. A separate
`VP_COMMAND` would follow the example of [pnpm's `npm_command`](https://pnpm.io/cli/run#environment).
Both require consumers to reconcile separate variables across nested
launches. The existing first-field convention lets us update the version
and command together. Consumers that compare the whole string must switch
to reading individual fields.

## Future work

Other commands have no known consumer for this field. The following
values illustrate possible extensions. The CLI does not emit them today.

| Invocation                    | Possible future value       |
| ----------------------------- | --------------------------- |
| `vp dlx create-vue`           | `vp/1.11.1 command/dlx`     |
| `vp exec eslint`              | `vp/1.11.1 command/exec`    |
| `vp run build` or `vpr build` | `vp/1.11.1 command/run`     |
| `vp migrate`                  | `vp/1.11.1 command/migrate` |
| `vp format src`               | `vp/1.11.1 command/fmt`     |
| `vp -C app i`                 | `vp/1.11.1 command/install` |
| `vp pm list`                  | `vp/1.11.1 command/pm`      |
| `vpx script.ts`               | `vp/1.11.1 command/vpx`     |

Before adding more names, resolve these questions.

- Which names can we keep stable if commands move or change names?
  Should `vp node` report `node` or `env`? Should `vp pm list` report
  the group or the subcommand?
- How should the task runner identify a command such as `vp build`
  when it runs the command without starting a new CLI process?
- How can all child processes receive the right value? Tokio tasks
  created with `spawn` or `spawn_blocking` do not inherit task-local state.
