/**
 * Typed access to the env values that `.env.schema` declares.
 *
 * Re-exports the varlock runtime that the injected Vite integration
 * initializes, so `ENV` here and the plugin's build-time replacements read the
 * same copy of varlock.
 */
// oxlint-disable-next-line import/export -- varlock/env re-exports its named exports from an internal chunk, which this rule does not follow.
export * from 'varlock/env';
