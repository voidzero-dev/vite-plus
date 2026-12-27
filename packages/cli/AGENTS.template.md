<!--VITE PLUS START-->

## Vite+

This project uses Vite+, a web toolchain that combines Vite (`vp dev`, `vp build` with Rolldown), Vitest (`vp test`), Oxlint (`vp lint`), Oxfmt (`vp fmt`), tsdown (`vp pack`), and Vite Task (`vp run`).

Use `vp` for tooling and package management. If unavailable on PATH, use the project's local `vp`. Import tool APIs from `vite-plus` or its subpaths (e.g. `vite-plus/test`, `vite-plus/pack`).

Prefer project scripts and tasks via `vp run <name>` (`vpr dev` runs the project's dev task, while `vp dev` starts Vite). Fall back to `vp check` and `vp test` for validation.

Use `vp help` or search `node_modules/vite-plus/docs/` by command or config key.

<!--VITE PLUS END-->
