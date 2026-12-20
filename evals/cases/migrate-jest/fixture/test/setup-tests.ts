import '@testing-library/jest-dom'

expect.extend({
  toBePositive(received: number) {
    const pass = typeof received === 'number' && received > 0
    return {
      pass,
      message: () => `expected ${received} to be positive`,
    }
  },
})
