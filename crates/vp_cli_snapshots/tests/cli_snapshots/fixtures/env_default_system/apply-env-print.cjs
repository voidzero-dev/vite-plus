// Apply the output of `vp env print` for each scope of the arguments in a shell, and
// report the Node.js, the npm and the pnpm that the shell then finds.
const { execFileSync } = require('node:child_process');

const env = { ...process.env, VP_SHELL: 'bash' };
for (const scope of process.argv.slice(2)) {
  console.log(`vp env print ${scope}`);
  const snippet = execFileSync('vp', ['env', 'print', scope], { encoding: 'utf8', env });
  const commands = ['node report-node.cjs', 'node report-pnpm.cjs', 'npm'];
  execFileSync('sh', ['-ec', [snippet, ...commands].join('\n')], { stdio: 'inherit' });
}
