import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Run `action` with a new directory that only this user can read, and remove it. */
export async function withTemporaryDirectory<T>(
  action: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-'));
  try {
    return await action(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
