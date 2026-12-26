This project uses Vite, Vitest, ESLint, and Prettier as separate tools. Migrate it to Vite+, so that one toolchain runs dev, build, test, lint, and format.

Keep the current behavior: the same lint rules (including TypeScript and type-aware rules), formatter options, ignored files, and Vite settings. The npm scripts must still work after the migration.
