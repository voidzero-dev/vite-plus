import { expect as projectExpect } from 'vitest';
import { expect as runnerExpect, test } from 'vite-plus/test';

test('vitest and vite-plus/test are the same instance', () => {
  runnerExpect(projectExpect).toBe(runnerExpect);
});
