# RFC: Report `command/create` in `VP_USER_AGENT`

## Motivation

[Issue #3589](https://github.com/voidzero-dev/vite-plus/issues/3589) asks how
an initializer can tell `vp create vue` from `vp dlx create-vue`. With
`vp create`, the initializer can leave the install prompt and final
instructions to Vite+. With `vp dlx`, it handles those steps itself.

Previously, both commands set `VP_USER_AGENT=vp/<version>`. The package
manager can replace `npm_config_user_agent` and report `npm_command=dlx`
in either case.

## Design

Reserve a space-separated `command/<name>` field in `VP_USER_AGENT`.
Only `vp create` appends it for its templates and generators.

| Invocation          | Value seen by the initializer |
| ------------------- | ----------------------------- |
| `vp create vue`     | `vp/1.11.1 command/create`    |
| `vp dlx create-vue` | `vp/1.11.1`                   |

The first field identifies the CLI that runs the command, including a
project-local CLI when the global CLI delegates to it. The command field
excludes arguments, package names and paths. This change leaves
`npm_config_user_agent` and HTTP request headers unchanged.

### Delegation and inheritance

Each `vp`, `vpr` or `vpx` invocation resets `VP_USER_AGENT` to `vp/<version>`.
The JavaScript CLI appends `command/create` for `vp create`. Local
generators inherit that value.

For remote templates, `vp create` passes a private flag to its own `dlx`
entry point. The flag tells `dlx` to restore `command/create` before it
runs the template. If the template starts its own `vp dlx`, that invocation
inherits the same value but receives no flag.

### Limits of the signal

`command/create` means the nearest explicit Vite+ command that launched
this process or one of its parents was `vp create`.

- If a wrapper initializer starts another initializer with `vp dlx`,
  the inner initializer sees only `vp/<version>`. With `npx` or `pnpm dlx`,
  the inner initializer inherits `command/create`.
- A process can outlive the template. For example, an editor that the
  template opens can pass `command/create` to its terminals. A new `vp`
  invocation resets the value for its own children.

### Reading the value

Read the first field for the product and version. Match `command/create`
as a whole field and ignore unknown fields.

```js
const fromCreate = process.env.VP_USER_AGENT?.split(' ').includes('command/create') ?? false;
```

If the field is absent, including on older versions, keep the initializer's
usual defaults. Always respect explicit user choices. The field does not
guarantee that Vite+ will install dependencies or that installation will succeed.

## Prior art and alternatives

[npm](https://docs.npmjs.com/cli/v11/using-npm/config/#user-agent) includes
execution context such as `workspaces/false` in its user agent.
[AWS CLI](https://github.com/aws/aws-cli/blob/2.15.0/tests/unit/customizations/test_commands.py#L213-L222)
uses `command/s3.cp` for `aws s3 cp`. Vite+ exposes the field locally
through the environment.

A dedicated `VP_CREATE` or a general `VP_COMMAND`, like
[pnpm's `npm_command`](https://pnpm.io/cli/run#environment), would require
each new invocation to reset a second variable. Extending `VP_USER_AGENT`
keeps the version and command together. Consumers that compare the whole
string must switch to reading individual fields.

## Future work

The CLI does not emit the following values. No known consumer needs them yet.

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
