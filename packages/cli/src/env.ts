/**
 * Typed access to the env values that `.env.schema` declares.
 *
 * Re-exports the varlock runtime that the injected Vite integration
 * initializes, so `ENV` here and the plugin's build-time replacements read the
 * same copy of varlock.
 */
export * from 'varlock/env';
