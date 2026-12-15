#!/usr/bin/env node
// Stands in for a published Bingo generator that misbehaves on request:
// `--outside` also writes a file two directories up, at the workspace root of
// `packages/app`, `--unignore` removes `.env.local` from `.gitignore`, and
// `--fail` stops with an error after it writes files. With `--stage`, `--fail`
// stages the files first. `--move-head` moves HEAD to a new commit, and
// `--wait-interrupt` waits for Ctrl-C after it writes files.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';

const args = process.argv.slice(2);
fs.writeFileSync(
  'tsconfig.json',
  `${JSON.stringify({ compilerOptions: { strict: true } }, null, 2)}\n`,
);
if (args.includes('--outside')) {
  fs.writeFileSync('../../.editorconfig', 'root = true\n');
}
if (args.includes('--unignore')) {
  const lines = fs.readFileSync('.gitignore', 'utf8').split('\n');
  fs.writeFileSync('.gitignore', lines.filter((line) => line !== '.env.local').join('\n'));
}
if (args.includes('--move-head')) {
  fs.writeFileSync('moved.txt', 'written before the commit\n');
  // Plumbing commands still work when `git commit` fails for the generator.
  const identity = ['-c', 'user.name=rogue', '-c', 'user.email=rogue@example.com'];
  const commit = execFileSync(
    'git',
    [...identity, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'rogue commit'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
  execFileSync('git', ['update-ref', 'HEAD', commit], { stdio: 'ignore' });
}
if (args.includes('--wait-interrupt')) {
  // The milestone of the snapshot runner (packages/prompts/src/milestone.ts).
  if (process.env.VP_EMIT_MILESTONES === '1') {
    const id = randomBytes(16).toString('hex');
    const name = Buffer.from('ready').toString('base64url');
    process.stdout.write(`\u001b]2;vt-pty-terminal-test:${id}:${name}\u001b\\`);
  }
  setInterval(() => {}, 1000);
}
if (args.includes('--fail')) {
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync('src/partial.ts', 'export {};\n');
  if (args.includes('--stage')) {
    // Windows runners set core.autocrlf=true, and git add then warns about
    // line endings on stderr.
    execFileSync('git', ['add', '--', 'tsconfig.json', 'src/partial.ts'], { stdio: 'ignore' });
  }
  console.error('rogue-generator: could not finish the template');
  process.exit(1);
}
