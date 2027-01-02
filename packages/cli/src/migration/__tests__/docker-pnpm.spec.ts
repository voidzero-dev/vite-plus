import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { noteDockerPnpmWorkspace } from '../migrator/removed-tools.ts';
import { createMigrationReport } from '../report.ts';

const install = 'RUN pnpm install --frozen-lockfile\n';
const lockOnly = `# syntax=docker/dockerfile:1\nARG NODE=24 \\\n  PNPM=10\nFROM --platform=$BUILDPLATFORM node:$NODE AS build\nCOPY package.json pnpm-lock.yaml ./\n${install}`;

let root: string;

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

/** The manual steps after a migration that added an override and wrote the lockfile. */
function migrate(before = {}): Array<string> {
  const report = createMigrationReport();
  noteDockerPnpmWorkspace(root, { overrides: {}, lockfileMtime: 1, ...before }, report);
  expect(report.warnings).toEqual([]);
  return report.manualSteps;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-docker-pnpm-'));
  write('pnpm-workspace.yaml', 'overrides:\n  "vite@*": "catalog:"\n');
  write('pnpm-lock.yaml', '');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it('lists the Dockerfiles that name only the lockfile', () => {
  for (const file of [
    'Dockerfile',
    'web/Dockerfile-dev',
    'docker/api.dockerfile',
    'Containerfile',
    'Dockerfile.cmd',
    'Dockerfile.txt',
  ]) {
    write(file, lockOnly);
  }
  write(
    'path/Dockerfile',
    `FROM node:24\r\n\r\n# Files\r\nCOPY ./package.json ./pnpm-lock.yaml /app/\n${install}`,
  );
  write('all/Dockerfile', `FROM node:24\nCOPY . .\n${install}`);
  write('all/Dockerfile.prod.dockerignore', '!pnpm-lock.yaml\n');
  write('both/Dockerfile', `FROM node:24\nCOPY pnpm-lock.yaml pnpm-workspace.yaml ./\n${install}`);
  write('docs/Dockerfile_intro.markdown', `# Image\n\nFrom the root:\n\n${lockOnly}`);
  write('old/Dockerfile', 'FROM node:24\nCOPY old-pnpm-lock.yaml pnpm-lock.yaml.template ./\n');
  write('comment/Dockerfile', `# pnpm-lock.yaml\nFROM node:24\nCOPY . .\n${install}`);
  // These have their own lockfile, so the migration does not affect them.
  write('other/deploy/Dockerfile', lockOnly);
  write('other/pnpm-lock.yaml', '');
  write(
    'other.Dockerfile',
    `FROM node:24\nCOPY other/package.json other/pnpm-lock.yaml ./\n${install}`,
  );
  write('site/Dockerfile', 'FROM node:24\nCOPY package-lock.json* pnpm-lock.yaml* ./\n');
  write('site/bun.lockb', '');

  expect(migrate()).toEqual([
    '`pnpm install --frozen-lockfile` now needs `pnpm-workspace.yaml` next to `pnpm-lock.yaml`, and pnpm 10.6.2 or later. Check these files, which name only the lockfile: "Containerfile", "Dockerfile", "Dockerfile.cmd", "Dockerfile.txt", "docker/api.dockerfile", "path/Dockerfile", "web/Dockerfile-dev"',
  ]);
});

it('says nothing if the lockfile or the overrides did not change', () => {
  write('Dockerfile', lockOnly);
  expect(migrate()).toHaveLength(1);
  expect(migrate({ overrides: { 'vite@*': 'catalog:' } })).toEqual([]);
  expect(
    migrate({ lockfileMtime: fs.statSync(path.join(root, 'pnpm-lock.yaml')).mtimeMs }),
  ).toEqual([]);
});
