import cliPkg from '../../package.json' with { type: 'json' };

// Mark only the dlx call that launches a remote template. The template can
// also start its own `vp dlx` with the same inherited user agent.
export const CREATE_DLX = '--internal-create-dlx';

// Only CLI entry points reset the inherited value. Use this package's
// version even when a different global version launched it.
export function setUserAgent(command?: 'create'): void {
  const product = `vp/${cliPkg.version}`;
  process.env.VP_USER_AGENT = command ? `${product} command/${command}` : product;
}
