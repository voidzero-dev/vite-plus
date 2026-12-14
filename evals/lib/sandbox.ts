import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

/** Environment variables for a process in the sandbox. */
export type SandboxEnv = Record<string, string>;

/**
 * One throwaway environment for one trial. Everything the agent may touch lives
 * under `root`, outside the repository:
 *
 *   root/project      the fixture copy the agent migrates
 *   root/home         $HOME (npm cache, git and Claude Code config)
 *   root/tmp          $TMPDIR
 *   root/vp-home      $VP_HOME for the project's own vp
 *   root/npm-global   npm's global prefix, for `npm install -g`
 */
export interface Sandbox {
  root: string;
  project: string;
  /** Environment for setup, the agent's tools, and grader commands. No credentials. */
  env: SandboxEnv;
  dispose(): void;
}

// Keep only the registry address and loopback proxy bypass from the local
// registry's environment. Its throwaway Yarn/Bun cache and TMPDIR entries point
// into the system temp directory, which the agent cannot see.
const REGISTRY_ENV_KEY = /REGISTRY|WHITELIST|PROXY/i;

export function createSandbox(fixtureDir: string, registryEnv: SandboxEnv): Sandbox {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'vp-eval-')));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const vpHome = path.join(root, 'vp-home');
  const npmGlobal = path.join(root, 'npm-global');
  cpSync(fixtureDir, project, { recursive: true });
  for (const dir of [home, tmp, vpHome, path.join(npmGlobal, 'bin')]) {
    mkdirSync(dir, { recursive: true });
  }

  const registry = Object.fromEntries(
    Object.entries(registryEnv).filter(([key]) => REGISTRY_ENV_KEY.test(key)),
  );
  const env = {
    // Only the Node.js that runs this script and the system tools. The global
    // Vite+ shims (`vp`, `node`, `npm`) and the developer's shell setup stay out.
    PATH: [
      path.dirname(process.execPath),
      path.join(npmGlobal, 'bin'),
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(path.delimiter),
    HOME: home,
    TMPDIR: tmp,
    USER: userInfo().username,
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    VP_HOME: vpHome,
    VP_SELF_SETUP_NO_MODIFY_PATH: '1',
    GIT_AUTHOR_NAME: 'Vite+ Eval',
    GIT_AUTHOR_EMAIL: 'eval@vite-plus.invalid',
    GIT_COMMITTER_NAME: 'Vite+ Eval',
    GIT_COMMITTER_EMAIL: 'eval@vite-plus.invalid',
    // npm's default prefix is the Node.js installation, which is read-only.
    npm_config_prefix: npmGlobal,
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    ...registry,
  } satisfies SandboxEnv;

  return {
    root,
    project,
    env,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
