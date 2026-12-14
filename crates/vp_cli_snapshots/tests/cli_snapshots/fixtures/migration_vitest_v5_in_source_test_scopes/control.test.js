test.sequential('normal control', () => { expect(() => { throw new Error(''); }).toThrow(''); });
