test.sequential('another runner', () => { expect(() => { throw new Error('boom'); }).toThrow(''); });
