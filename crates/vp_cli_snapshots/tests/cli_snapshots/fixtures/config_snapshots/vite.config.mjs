import { appendFileSync } from 'node:fs';

function lint() {
  appendFileSync('evaluations.txt', 'evaluated\n');
  return { rules: {} };
}

export default {
  run: { tasks: { verify: { command: 'vp check input.js && vp check --no-lint input.js' } } },
  staged: { '*.js': 'vp check' },
  fmt: { semi: false },
  lint: lint(),
};
