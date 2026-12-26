import type { ResolvedConfig } from 'vite';

/** The warnings that this process printed. A dev restart resolves the config again. */
const printed = new Set<string>();

/** Print `message` once per process, as a warning of `config`. */
export function warnOnce(config: ResolvedConfig, message: string): void {
  if (!printed.has(message)) {
    printed.add(message);
    // Like Vite, timestamp only the logs of a server, not build output.
    config.logger.warn(message, { timestamp: config.command === 'serve' });
  }
}
