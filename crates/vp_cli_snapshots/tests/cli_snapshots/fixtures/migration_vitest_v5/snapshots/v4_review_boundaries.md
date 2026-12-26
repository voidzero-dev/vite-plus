# v4_review_boundaries

Review kebab-case and config name filters, descriptor restoration callbacks, matcher type aliases, and Temporal initialized in a separate setup file.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 3 files had imports rewritten
! Warnings:
  - Vitest v5: 6 review items

clock.test.ts
  2:23 REVIEW [temporal-system-time] vi.setSystemTime now changes Temporal even without fake timers; toNotFake does not preserve this behavior.
    Docs: https://vitest.dev/guide/migration/#fake-timers-and-setsystemtime-now-mock-temporal

environment.ts
  3:37 REVIEW [global-descriptors] populateGlobal().originals stores descriptors; restore them with Object.defineProperty, not assignment.
    Docs: https://vitest.dev/guide/migration/#populateglobal-returns-descriptors-in-originals

matchers.d.ts
  2:35 REVIEW [assertion-types] Update custom matcher declarations from Assertion<T> to Assertion<R, T> (return type R first, such as R extends void | Promise<void>, and received type T second) or declare the method on Matchers<R, T>; review jest.Matchers augmentations.
    Docs: https://vitest.dev/guide/migration/#assertion-types-expose-return-and-received-types
  3:15 REVIEW [assertion-types] Review old assertion generics; v5 uses Assertion<R, T> (return type R first, received type T second) and Matchers<R, T>.
    Docs: https://vitest.dev/guide/migration/#assertion-types-expose-return-and-received-types

package.json
  10:1 REVIEW [test-name-pattern] Review test-name patterns across suite boundaries; full names now use > separators.
    Docs: https://vitest.dev/guide/migration/#testnamepattern-matches-the-joined-full-name

vite.config.ts
  17:35 REVIEW [test-name-pattern] Review test-name patterns across suite boundaries; full names now use > separators.
    Docs: https://vitest.dev/guide/migration/#testnamepattern-matches-the-joined-full-name
```
