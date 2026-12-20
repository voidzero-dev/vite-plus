import path from 'node:path';

export default {
  staged: {
    // A function builds the whole command, including file names.
    '*.txt': (files: ReadonlyArray<string>) =>
      `node step.mjs ${files.map((file) => path.basename(file)).join(',')}`,
    // A nested array runs its commands in parallel. `first` finishes after `second`.
    '*.md': [['node step.mjs first --wait=second --delay=200', 'node step.mjs second --wait=first'], 'node step.mjs last'],
    '*.json': {
      title: 'Check JSON in-process',
      task: (files: ReadonlyArray<string>, { log }: { log: (...args: Array<unknown>) => void }) => {
        log('checked %d file(s)', files.length);
      },
    },
    '*.bad': {
      title: 'Reject bad files',
      task: () => {
        throw 'bad file';
      },
    },
  },
};
