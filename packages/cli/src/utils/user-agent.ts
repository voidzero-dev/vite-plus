import cliPkg from '../../package.json' with { type: 'json' };

// Only used between two entry points of the same package. An inherited
// user agent cannot distinguish this handoff from a new `vp dlx` command.
export const CREATE_DLX = '--internal-create-dlx';

// Initialize only in CLI entry points, so library imports leave the host's
// environment alone. A new invocation advertises the version executing it,
// including when the global CLI delegates to a different local version.
export function setUserAgent(command: string | null): void {
  const product = `vp/${cliPkg.version}`;
  process.env.VP_USER_AGENT = command ? `${product} command/${command}` : product;
}
