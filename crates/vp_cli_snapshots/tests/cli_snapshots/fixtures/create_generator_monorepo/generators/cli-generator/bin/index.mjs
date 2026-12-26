#!/usr/bin/env node
// Passes every mode to Bingo's CLI. The template names the repository of
// tools/legacy-app in about.repository, so in transition mode Bingo's CLI
// treats tools/legacy-app as a new copy of the template: it deletes every
// file except .git, deletes the local tags, and amends HEAD.
import { createTemplate, runTemplateCli } from 'bingo';

const template = createTemplate({
  about: { name: 'cli-generator', repository: { owner: 'acme', repository: 'acme-app' } },
  options: {},
  produce() {
    return { files: { 'generated.txt': 'generated\n' } };
  },
});

process.exitCode = await runTemplateCli(template);
