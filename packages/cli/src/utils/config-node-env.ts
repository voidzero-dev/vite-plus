import { getEnv } from '@voidzero-dev/vite-task-client';

/** Match Vite's NODE_ENV initialization for CLI metadata reads. */
export function configNodeEnv(): string {
  return (process.env.NODE_ENV ?? getEnv('NODE_ENV')) || 'development';
}
