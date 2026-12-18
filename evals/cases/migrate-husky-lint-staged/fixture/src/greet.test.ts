import { describe, expect, it } from 'vitest'

import { greet, isNonEmpty } from './greet'

describe('greet', () => {
  it('greets a provided name and falls back when blank', () => {
    expect(greet('Vite+')).toBe('Hello, Vite+!')
    expect(greet('   ')).toBe('Hello, world!')
  })

  it('detects non-empty strings', () => {
    expect(isNonEmpty('hello')).toBe(true)
    expect(isNonEmpty('   ')).toBe(false)
  })
})
