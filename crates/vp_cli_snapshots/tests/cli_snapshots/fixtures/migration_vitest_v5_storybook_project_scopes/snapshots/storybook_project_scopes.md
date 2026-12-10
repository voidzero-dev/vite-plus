# storybook_project_scopes

Use Storybook story patterns to keep jsdom text assertions unchanged without ownership reviews, while still migrating browser assertions.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 files had imports rewritten
```

## `vpt print-file src/account.test.tsx src/routes/account.stories.tsx src/unrelated.js .storybook-test/main.ts`

```
import { expect } from 'vite-plus/test';
export function checkAccount(element) {
  expect(element).toHaveTextContent('Could not save your display name.');
  expect(element).toHaveTextContent('Could not save your display name.');
  expect(element).toHaveTextContent('Could not load profile information.');
}
import { expect } from 'vite-plus/test';
export function checkBrowser(element) { expect(element).toMatchTextContent('partial'); }
export function checkOtherRunner(element) { expect(element).toHaveTextContent('partial'); }
const config = { stories: ['../src/routes/**/*.stories.tsx'] };
export default config;
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
