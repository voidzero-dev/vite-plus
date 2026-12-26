if (import.meta.vitest) { test.sequential('excluded', () => { expect(() => { throw new Error('boom'); }).toThrow(''); }); }
