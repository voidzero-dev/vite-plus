import { resolve } from 'node:path';

import type { VoidZeroThemeConfig } from '@voidzero-dev/vitepress-theme';
import { extendConfig } from '@voidzero-dev/vitepress-theme/config';
import type { HeadConfig } from 'vitepress';
import { defineConfig } from 'vitepress';
import { groupIconMdPlugin, groupIconVitePlugin } from 'vitepress-plugin-group-icons';
import llmstxt from 'vitepress-plugin-llms';
import { withMermaid } from 'vitepress-plugin-mermaid';

import { resolveDocsSiteOrigin } from './site-origin.ts';

// Non-production deploys (the main preview, PR staging) serve their own
// copies of the install scripts and llms dumps, so the https://vite.plus
// installer shortcuts and absolute site URLs must point at the deploy's
// origin instead of production. The deploy workflows set DOCS_SITE_ORIGIN via
// the build-docs composite action; markdown content is rewritten through
// markdown-it below, and Vue components read the __DOCS_*__ define constants.
const siteOrigin = resolveDocsSiteOrigin();
const docsOrigin = siteOrigin || 'https://viteplus.dev';
const installShUrl = siteOrigin ? `${siteOrigin}/install.sh` : 'https://vite.plus';
const installPs1Url = siteOrigin ? `${siteOrigin}/install.ps1` : 'https://vite.plus/ps1';

function rewriteInstallUrls(text: string): string {
  if (!siteOrigin) {
    return text;
  }
  return text
    .replaceAll('https://vite.plus/ps1', installPs1Url)
    .replaceAll('https://vite.plus', installShUrl);
}

const guideSidebar = [
  {
    text: 'Introduction',
    items: [
      { text: 'Getting Started', link: '/guide/' },
      { text: 'Global CLI', link: '/guide/global-cli' },
      { text: 'Project-local CLI', link: '/guide/local-cli' },
      { text: 'Why Vite+', link: '/guide/why' },
    ],
  },
  {
    text: 'Set Up a Project',
    items: [
      { text: 'Creating a Project', link: '/guide/create' },
      {
        text: 'Migrate to Vite+',
        link: '/guide/migrate',
        items: [
          { text: 'Migration Rules', link: '/guide/migrate-rules' },
          { text: 'Migrate from Jest', link: '/guide/migrate-jest' },
          { text: 'Upgrade to Vitest 5', link: '/guide/vitest-v5' },
        ],
      },
      { text: 'Update Vite+', link: '/guide/upgrade-project' },
    ],
  },
  {
    text: 'Project Toolchain',
    items: [
      {
        text: 'Check',
        link: '/guide/check',
        items: [
          { text: 'Lint', link: '/guide/lint' },
          { text: 'Format', link: '/guide/fmt' },
        ],
      },
      { text: 'Test', link: '/guide/test' },
      { text: 'Dev', link: '/guide/dev' },
      { text: 'Build', link: '/guide/build' },
      { text: 'Pack', link: '/guide/pack' },
      {
        text: 'Run',
        link: '/guide/run',
      },
      {
        text: 'Task Caching',
        link: '/guide/cache',
        items: [
          { text: 'Automatic Data Tracking', link: '/guide/automatic-data-tracking' },
          { text: 'Remote Caching', link: '/guide/remote-caching' },
          { text: 'GitHub Actions Cache', link: '/guide/github-actions-cache' },
        ],
      },
      { text: 'Writing Plugins', link: '/guide/writing-plugins' },
      {
        text: 'Running Binaries',
        items: [
          { text: 'Overview', link: '/guide/vpx' },
          { text: 'vp dlx', link: '/guide/package-management/dlx' },
        ],
      },
      { text: 'Commit Hooks', link: '/guide/commit-hooks' },
      { text: 'Env Files', link: '/guide/dotenv' },
      { text: 'Monorepo Guide', link: '/guide/monorepo' },
    ],
  },
  {
    text: 'Package Management',
    items: [
      { text: 'Overview', link: '/guide/package-management/' },
      {
        text: 'Package Manager Selection',
        link: '/guide/package-management/package-manager-selection',
      },
      { text: 'Global Packages', link: '/guide/package-management/global-packages' },
      {
        text: 'Core Commands',
        items: [
          { text: 'install', link: '/guide/package-management/install' },
          { text: 'add', link: '/guide/package-management/add' },
          { text: 'remove', link: '/guide/package-management/remove' },
          { text: 'update', link: '/guide/package-management/update' },
          { text: 'dedupe', link: '/guide/package-management/dedupe' },
          { text: 'outdated', link: '/guide/package-management/outdated' },
          { text: 'list', link: '/guide/package-management/list' },
          { text: 'why', link: '/guide/package-management/why' },
          { text: 'info', link: '/guide/package-management/info' },
          { text: 'link', link: '/guide/package-management/link' },
          { text: 'unlink', link: '/guide/package-management/unlink' },
          { text: 'rebuild', link: '/guide/package-management/rebuild' },
          { text: 'dlx', link: '/guide/package-management/dlx#' },
        ],
      },
      {
        text: 'Forwarded Commands',
        collapsed: true,
        items: [
          {
            text: 'Install and Cleanup',
            items: [
              { text: 'pm ci', link: '/guide/package-management/ci' },
              { text: 'pm prune', link: '/guide/package-management/prune' },
            ],
          },
          {
            text: 'Inspection and Diagnostics',
            items: [
              { text: 'pm licenses', link: '/guide/package-management/licenses' },
              { text: 'pm search', link: '/guide/package-management/search' },
              { text: 'pm audit', link: '/guide/package-management/audit' },
              { text: 'pm fund', link: '/guide/package-management/fund' },
              { text: 'pm ping', link: '/guide/package-management/ping' },
            ],
          },
          {
            text: 'Local Development',
            items: [
              { text: 'pm approve-builds', link: '/guide/package-management/approve-builds' },
              { text: 'pm patch', link: '/guide/package-management/patch' },
              { text: 'pm patch-commit', link: '/guide/package-management/patch-commit' },
            ],
          },
          {
            text: 'Publishing',
            items: [
              { text: 'pm pack', link: '/guide/package-management/pack' },
              { text: 'pm version', link: '/guide/package-management/version' },
              { text: 'pm publish', link: '/guide/package-management/publish' },
              { text: 'pm stage', link: '/guide/package-management/stage' },
              { text: 'pm dist-tag', link: '/guide/package-management/dist-tag' },
              { text: 'pm deprecate', link: '/guide/package-management/deprecate' },
            ],
          },
          {
            text: 'Registry and Accounts',
            items: [
              { text: 'pm login', link: '/guide/package-management/login' },
              { text: 'pm logout', link: '/guide/package-management/logout' },
              { text: 'pm whoami', link: '/guide/package-management/whoami' },
              { text: 'pm token', link: '/guide/package-management/token' },
              { text: 'pm owner', link: '/guide/package-management/owner' },
              { text: 'pm team', link: '/guide/package-management/team' },
            ],
          },
          {
            text: 'Configuration and Maintenance',
            items: [
              { text: 'pm config', link: '/guide/package-management/config' },
              { text: 'pm pkg', link: '/guide/package-management/pkg' },
              { text: 'pm cache', link: '/guide/package-management/cache' },
            ],
          },
        ],
      },
    ],
  },
  {
    text: 'Global CLI',
    items: [
      { text: 'Homebrew', link: '/guide/homebrew' },
      { text: 'Environment', link: '/guide/env' },
      { text: 'Upgrading Vite+', link: '/guide/upgrade' },
      { text: 'Removing Vite+', link: '/guide/implode' },
    ],
  },
  {
    text: 'Workflow',
    items: [
      { text: 'IDE Integration', link: '/guide/ide-integration' },
      { text: 'CI', link: '/guide/ci' },
      { text: 'Docker', link: '/guide/docker' },
    ],
  },
  {
    text: 'Reference',
    items: [
      { text: 'Troubleshooting', link: '/guide/troubleshooting' },
      { text: 'TLS and CA Certificates', link: '/guide/tls' },
    ],
  },
];

export default extendConfig(
  withMermaid(
    defineConfig({
      title: 'Vite+',
      titleTemplate: ':title | The Unified Toolchain for the Web',
      description: 'The Unified Toolchain for the Web',
      cleanUrls: true,
      head: [
        ['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
        [
          'link',
          {
            rel: 'preconnect',
            href: 'https://fonts.gstatic.com',
            crossorigin: 'true',
          },
        ],
        ['meta', { name: 'theme-color', content: '#7474FB' }],
        ['meta', { property: 'og:type', content: 'website' }],
        ['meta', { property: 'og:site_name', content: 'Vite+' }],
        ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
        ['meta', { name: 'twitter:site', content: '@voidzerodev' }],
      ],
      vite: {
        define: {
          __DOCS_ORIGIN__: JSON.stringify(docsOrigin),
          __DOCS_INSTALL_SH_URL__: JSON.stringify(installShUrl),
          __DOCS_INSTALL_PS1_URL__: JSON.stringify(installPs1Url),
        },
        optimizeDeps: {
          include: ['mermaid > @braintree/sanitize-url'],
        },
        resolve: {
          alias: [
            { find: '@local-assets', replacement: resolve(import.meta.dirname, 'theme/assets') },
            { find: '@layouts', replacement: resolve(import.meta.dirname, 'theme/layouts') },
            // dayjs ships CJS by default; redirect to its ESM build so
            // mermaid (imported via vitepress-plugin-mermaid) works in dev
            { find: /^dayjs$/, replacement: 'dayjs/esm' },
          ],
        },
        plugins: [
          groupIconVitePlugin({
            customIcon: {
              tsdown: 'https://tsdown.dev/tsdown.svg',
            },
          }),
          llmstxt({
            ignoreFiles: ['team.md'],
            description: 'The Unified Toolchain for the Web',
            details: '',
          }),
        ],
      },
      themeConfig: {
        variant: 'viteplus' as VoidZeroThemeConfig['variant'],
        nav: [
          {
            text: 'Guide',
            link: '/guide/',
            activeMatch: '^/guide/',
          },
          {
            text: 'Config',
            link: '/config/',
            activeMatch: '^/config/',
          },
          {
            text: 'Resources',
            items: [
              { text: 'Team', link: '/team' },
              { text: 'GitHub', link: 'https://github.com/voidzero-dev/vite-plus' },
              { text: 'Releases', link: 'https://github.com/voidzero-dev/vite-plus/releases' },
              {
                text: '1.0 Announcement',
                link: 'https://voidzero.dev/posts/announcing-vite-plus-1-0',
              },
              {
                text: 'Contributing',
                link: 'https://github.com/voidzero-dev/vite-plus/blob/main/CONTRIBUTING.md',
              },
            ],
          },
        ],
        sidebar: {
          '/guide/': guideSidebar,
          '/config/': [
            {
              text: 'Configuration',
              items: [
                { text: 'Configuring Vite+', link: '/config/' },
                { text: 'Create', link: '/config/create' },
                { text: 'Run', link: '/config/run' },
                { text: 'Format', link: '/config/fmt' },
                { text: 'Lint', link: '/config/lint' },
                { text: 'Check', link: '/config/check' },
                { text: 'Test', link: '/config/test' },
                { text: 'Build', link: '/config/build' },
                { text: 'Pack', link: '/config/pack' },
                { text: 'Staged', link: '/config/staged' },
                { text: 'Dotenv', link: '/config/dotenv' },
              ],
            },
          ],
        },
        socialLinks: [
          { icon: 'github', link: 'https://github.com/voidzero-dev/vite-plus' },
          { icon: 'x', link: 'https://x.com/voidzerodev' },
          { icon: 'discord', link: 'https://discord.gg/cC6TEVFKSx' },
          { icon: 'bluesky', link: 'https://bsky.app/profile/voidzero.dev' },
        ],
        outline: {
          level: [2, 3],
        },
        search: {
          provider: 'local',
        },

        footer: {
          copyright: `© ${new Date().getFullYear()} VoidZero Inc. and Vite+ contributors.`,
          nav: [
            {
              title: 'Company',
              items: [
                { text: 'VoidZero', link: 'https://voidzero.dev' },
                { text: 'Vite', link: 'https://vite.dev' },
                { text: 'Vitest', link: 'https://vitest.dev' },
                { text: 'Rolldown', link: 'https://rolldown.rs' },
                { text: 'Oxc', link: 'https://oxc.rs' },
              ],
            },
          ],
          social: [
            { icon: 'github', link: 'https://github.com/voidzero-dev/vite-plus' },
            { icon: 'x', link: 'https://x.com/voidzerodev' },
            { icon: 'discord', link: 'https://discord.gg/cC6TEVFKSx' },
            { icon: 'bluesky', link: 'https://bsky.app/profile/voidzero.dev' },
          ],
        },
      },
      transformHead({ page, pageData: { frontmatter } }): Array<HeadConfig> {
        const url = 'https://viteplus.dev/' + page.replace(/\.md$/, '').replace(/index$/, '');
        const title = typeof frontmatter.title === 'string' ? frontmatter.title : 'Vite+';
        const description =
          typeof frontmatter.description === 'string'
            ? frontmatter.description
            : 'The Unified Toolchain for the Web';
        return [
          ['meta', { property: 'og:title', content: title }],
          [
            'meta',
            {
              property: 'og:image',
              content: `https://viteplus.dev/${frontmatter.cover ?? 'og.jpg'}`,
            },
          ],
          ['meta', { property: 'og:url', content: url }],
          ['meta', { property: 'og:description', content: description }],
          ['link', { rel: 'canonical', href: url }],
        ];
      },
      markdown: {
        // The highlighter has no grammar for the schema of `vp dotenv`.
        languageAlias: { env: 'dotenv', 'env-spec': 'dotenv' },
        config(md) {
          md.use(groupIconMdPlugin);
          if (siteOrigin) {
            md.core.ruler.push('rewrite-install-urls', (state) => {
              const walk = (tokens: typeof state.tokens) => {
                for (const token of tokens) {
                  if (
                    token.type === 'fence' ||
                    token.type === 'code_inline' ||
                    token.type === 'text'
                  ) {
                    token.content = rewriteInstallUrls(token.content);
                  }
                  if (token.type === 'link_open') {
                    const href = token.attrGet('href');
                    if (href) {
                      token.attrSet('href', rewriteInstallUrls(href));
                    }
                  }
                  if (token.children) {
                    walk(token.children);
                  }
                }
              };
              walk(state.tokens);
            });
          }
        },
      },
    }),
  ),
);
