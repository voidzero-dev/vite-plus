# Security Policy

## Reporting a Vulnerability

Before submitting a report, check the [published security advisories](https://github.com/voidzero-dev/vite-plus/security/advisories) to avoid duplicates.

Please [report security vulnerabilities privately](https://github.com/voidzero-dev/vite-plus/security/advisories/new). Include the affected version, reproduction steps, security impact, and what an attacker can achieve beyond their existing privileges.

Please report vulnerabilities in upstream tools directly to their maintainers, unless the affected code is bundled with Vite+ or the issue is caused by Vite+ integration.

## Threat Model and Scope

Vite+ assumes that users control their local environment, configuration, installation directories, and caches.

- **Project commands require a trusted workspace.** Commands such as `vp install`, `vp run`, `vp dlx`, `vp create`, and `vp migrate` may execute project code, load configuration, install dependencies, and run external tools using project registry settings.
- **Managed tools have a separate trust boundary.** Projects can select runtime and package manager versions. Project configuration must not redirect downloads of the global `vp` CLI or the executables it manages, or compromise their integrity across projects.
- **Passive inspection must not execute project code.** Shell completion and package metadata inspection must not implicitly execute repository-controlled code.

Reports that demonstrate a violation of these boundaries are in scope.

Expected behavior of project commands, including the use of project-defined registries and execution of project scripts, is generally out of scope. This also applies to reports that require existing write access to trusted installation or cache directories.

Security hardening suggestions that do not demonstrate a vulnerability can be submitted as feature requests.

If you are unsure whether an issue is in scope, please report it privately.
