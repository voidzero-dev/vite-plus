test('other runner', () => { expect(() => { throw new Error('boom'); }).toThrow(''); });
