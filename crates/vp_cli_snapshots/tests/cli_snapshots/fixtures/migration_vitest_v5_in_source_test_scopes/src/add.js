export const add = (a, b) => a + b;
if (import.meta.vitest) {
  test.sequential('in-source', () => {
    expect(add(2, 3)).toBe(5);
    expect(() => { throw new Error(''); }).toThrow('');
  });
}
