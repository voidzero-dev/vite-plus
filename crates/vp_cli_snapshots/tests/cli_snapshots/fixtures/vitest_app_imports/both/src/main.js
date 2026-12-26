import { expect as projectExpect } from 'vitest';
import { expect as runnerExpect } from 'vite-plus/test';

console.log(`Same instance: ${projectExpect === runnerExpect}`);
