test('other runner', () => { expect(() => { throw Error('boom'); }).toThrow(''); });
