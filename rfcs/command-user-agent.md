# RFC: Command information in `VP_USER_AGENT`

## Motivation

Both `vp create vue` and `vp dlx create-vue` run the same initializer.
In the first case Vite+ also manages project setup. The initializer can
skip a duplicate install prompt and leave the final instructions to Vite+.
In the second case the initializer owns those steps.

[Issue #3589](https://github.com/voidzero-dev/vite-plus/issues/3589) asks
for a way to tell the two cases apart. Both receive `VP_USER_AGENT=vp/<version>`.
The underlying package manager can replace `npm_config_user_agent` and
report `npm_command=dlx` in both cases. A package manager override can
also be present in either case.

## Design

Append a space-separated `command/<name>` field to the existing child
process variable. The first field remains `vp/<version>`, with the version
of the CLI that runs the command. A global CLI that delegates to a project
installation lets the local CLI report its own version.

| Invocation                    | Value seen by the tool      |
| ----------------------------- | --------------------------- |
| `vp create vue`               | `vp/1.11.1 command/create`  |
| `vp dlx create-vue`           | `vp/1.11.1 command/dlx`     |
| `vp exec eslint`              | `vp/1.11.1 command/exec`    |
| `vp run build` or `vpr build` | `vp/1.11.1 command/run`     |
| `vp migrate`                  | `vp/1.11.1 command/migrate` |
| `vp format src`               | `vp/1.11.1 command/fmt`     |
| `vp -C app i`                 | `vp/1.11.1 command/install` |
| `vp pm list`                  | `vp/1.11.1 command/pm`      |
| `vpx script.ts`               | `vp/1.11.1 command/vpx`     |

Use the canonical top-level command after resolving aliases. Keep arguments,
task names, package specifiers, paths and arbitrary user input out of the
value. Omit the field if the launcher cannot identify a command. Leave
`npm_config_user_agent` and HTTP request headers unchanged. The global CLI
uses the command selected in the interactive picker or accepted after a
spelling correction. The local CLI sets the field before loading user
configuration.

### Delegation and nesting

- The template launcher keeps the public command. A local generator and a
  remote template launched through the CLI's own `dlx` both see `create`.
  Similarly, `vpx` reports `vpx` whether it runs a script, a local binary
  or a downloaded package.
- A new CLI invocation replaces the inherited value. If a `vp run setup`
  script executes `vp dlx create-vue`, the initializer sees `dlx`. This
  rule also applies to a built-in such as `vp build` that the task runner
  executes without starting a new CLI process. Separate setup steps such
  as `vp install` and `vp fmt` after scaffolding report their own commands.
- Ordinary shims such as `node` and `npm` preserve an inherited value and
  leave it unset when invoked independently.

The template launcher must identify its internal dispatch explicitly.
An inherited `command/create` alone cannot tell whether a template has
started a separate `vp dlx` of its own.

### Reading the value

Read the first field for the product and version. Match a whole field
when testing for a command, and ignore unknown fields.

```js
const fromCreate = process.env.VP_USER_AGENT?.split(' ').includes('command/create') ?? false;
```

Older versions only report the product and version. When the command is
unknown, keep the initializer's usual defaults. Explicit user choices
take precedence. The field describes how the tool was launched. It cannot
guarantee that a later installation will run or succeed.

## Prior art and alternatives

[npm](https://docs.npmjs.com/cli/v11/using-npm/config/#user-agent) includes
execution context such as `workspaces/false` in its user agent.
[AWS CLI](https://github.com/aws/aws-cli/blob/2.15.0/tests/unit/customizations/test_commands.py#L213-L222)
uses `command/s3.cp` for `aws s3 cp`. Vite+ only needs the top-level name
and exposes it locally through the environment.

A dedicated `VP_CREATE` would solve the initializer case. A separate
`VP_COMMAND` would follow the example of [pnpm's `npm_command`](https://pnpm.io/cli/run#environment).
Both require consumers to reconcile separate variables across nested
launches. The existing first-field convention lets us update the version
and command together. Consumers that compare the whole string must switch
to reading individual fields.
