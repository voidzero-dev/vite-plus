# check_lint_fail_github_actions

## `vp check --no-fmt`

Lint diagnostics are GitHub Actions annotations, followed by the Vite+ summary

**Exit code:** 1

```
error: Lint issues found
::error file=src/index.js,line=2,endLine=2,col=3,endColumn=7,title=eslint(no-eval)::src/index.js:2:3: eval can be harmful.
::warning file=src/index.js,line=3,endLine=3,col=3,endColumn=14,title=eslint(no-console)::src/index.js:3:3: Unexpected console statement.

Found 1 error and 1 warning in 2 files (<duration>, <n> threads)
```

## `CLAUDECODE=1 vp check --no-fmt`

An agent environment does not replace the annotations

**Exit code:** 1

```
error: Lint issues found
::error file=src/index.js,line=2,endLine=2,col=3,endColumn=7,title=eslint(no-eval)::src/index.js:2:3: eval can be harmful.
::warning file=src/index.js,line=3,endLine=3,col=3,endColumn=14,title=eslint(no-console)::src/index.js:3:3: Unexpected console statement.

Found 1 error and 1 warning in 2 files (<duration>, <n> threads)
```
