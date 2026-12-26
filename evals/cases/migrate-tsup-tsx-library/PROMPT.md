This project is a TypeScript library that uses tsup for bundling, Vitest for tests, and tsx for running TypeScript scripts. Migrate it to Vite+, so that one toolchain handles library bundling, tests, and running TypeScript scripts.

Keep the current behavior: dual ESM and CJS package builds with type declarations, source maps, the JS banner, the same bundled and external dependency boundaries, working package exports for both ESM and CJS consumers, all test assertions, and all npm scripts (including the watch script, the Node preload script, and the executable TypeScript script).
