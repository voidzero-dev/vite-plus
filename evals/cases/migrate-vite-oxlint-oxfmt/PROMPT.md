This project uses Vite, Oxlint, and Oxfmt as separate tools. Migrate it to Vite+, so that one toolchain runs dev, build, test, lint, and format.

Keep the current behavior: the same lint rules, formatter options, ignored files, and Vite settings. The npm scripts must still work after the migration.
