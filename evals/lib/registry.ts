import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import { packLocalVitePlusPackages } from '../../packages/tools/src/pack-local-vite-plus.ts';

export interface LocalRegistry {
  url: string;
  env: Record<string, string>;
  stop(): void;
}

/**
 * Pack the checkout's `vite-plus` and `@voidzero-dev/vite-plus-core`. This does
 * not build: run `pnpm build` first when packages/cli or packages/core changed.
 */
export async function packCheckout(repoRoot: string, destination: string, reuse: boolean) {
  const packed = existsSync(destination)
    ? readdirSync(destination).filter((entry) => entry.endsWith('.tgz'))
    : [];
  if (reuse && packed.length === 2) {
    console.log(`Reusing packed Vite+ packages in ${destination}`);
    return;
  }
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  console.log('Packing the checkout build of vite-plus and @voidzero-dev/vite-plus-core...');
  await packLocalVitePlusPackages(repoRoot, destination);
}

/**
 * Serve the packed packages through the repository's local npm registry. Other
 * packages are proxied from the public registry.
 */
export async function startLocalRegistry(
  repoRoot: string,
  packagesDir: string,
): Promise<LocalRegistry> {
  const script = path.join(repoRoot, 'packages', 'tools', 'src', 'local-npm-registry.ts');
  const child = spawn(process.execPath, [script, '--serve', '--packages-dir', packagesDir], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const handshake = await new Promise<string>((resolve, reject) => {
    let buffered = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      const newline = buffered.indexOf('\n');
      if (newline !== -1) {
        resolve(buffered.slice(0, newline));
      }
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`local npm registry exited early (${code})`)));
  });
  child.stdout.resume();
  const parsed: unknown = JSON.parse(handshake);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('registry' in parsed) ||
    !('env' in parsed) ||
    typeof parsed.registry !== 'string' ||
    typeof parsed.env !== 'object' ||
    parsed.env === null
  ) {
    throw new Error(`Invalid local npm registry handshake: ${handshake}`);
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.env)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  return {
    url: parsed.registry,
    env,
    stop: () => {
      child.kill('SIGTERM');
    },
  };
}
