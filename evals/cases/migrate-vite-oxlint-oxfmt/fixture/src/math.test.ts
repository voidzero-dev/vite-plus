import { describe, expect, it } from 'vitest'

import { isEven, sum } from './math'

describe('math', () => {
  it('adds values', () => {
    expect(sum([1, 2, 3])).toBe(6)
  })

  it('detects even numbers', () => {
    expect(isEven(4)).toBe(true)
    expect(isEven(5)).toBe(false)
  })
})
