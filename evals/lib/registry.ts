import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import {
  isObjectValue,
  isStringRecord,
  parseJsonValue,
} from '../../packages/cli/src/utils/json-value.ts';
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
 * Start the repository's local npm registry. It serves the packed packages in
 * `packagesDir`, when given, and forwards every other request (metadata,
 * tarballs, search) to the public registry. The sandbox reaches the network
 * only through it.
 */
export async function startLocalRegistry(
  repoRoot: string,
  packagesDir: string | undefined,
  workDir: string,
): Promise<LocalRegistry> {
  const script = path.join(repoRoot, 'packages', 'tools', 'src', 'local-npm-registry.ts');
  // --snapshot-cache also rewrites packument `dist.tarball` URLs to this
  // loopback server. Without it, pnpm, Yarn, and Bun fetch tarballs straight
  // from registry.npmjs.org, which the sandbox's loopback-only network blocks.
  const args = [
    script,
    '--serve',
    '--snapshot-cache',
    path.join(workDir, 'registry-cache'),
    ...(packagesDir === undefined ? [] : ['--packages-dir', packagesDir]),
  ];
  // The registry also reads ./tarballs, ./mock-manifest.json, and
  // SNAP_LOCAL_VP_PACKAGES_DIR; keep those out with an empty working
  // directory and environment entry. Anthropic credentials stay out too: the
  // sandbox can read the environment of every process of this user.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name, value]) =>
        value !== undefined &&
        name !== 'SNAP_LOCAL_VP_PACKAGES_DIR' &&
        !name.startsWith('ANTHROPIC_'),
    ),
  );
  const child = spawn(process.execPath, args, {
    cwd: workDir,
    env,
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
  const parsed = parseJsonValue(handshake);
  const registryEnv = isObjectValue(parsed) ? parsed.env : undefined;
  if (
    !isObjectValue(parsed) ||
    typeof parsed.registry !== 'string' ||
    !isStringRecord(registryEnv)
  ) {
    throw new Error(`Invalid local npm registry handshake: ${handshake}`);
  }
  return {
    url: parsed.registry,
    env: registryEnv,
    stop: () => {
      child.kill('SIGTERM');
    },
  };
}
