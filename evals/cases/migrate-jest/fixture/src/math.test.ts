import { add, isPositive } from '@/math'

import { sumTax } from './calculator'

describe('math', () => {
  it('adds numbers and supports custom matchers', () => {
    expect(add(2, 3)).toBe(5)
    expect(add(2, 3)).toBePositive()
    expect(-4).not.toBePositive()
    expect(isPositive(10)).toBe(true)
  })

  it('sums tax using the path alias inside source modules', () => {
    expect(sumTax(100, 0.2)).toBe(120)
  })

  it('keeps the environment label from setupFiles', () => {
    expect(process.env.APP_ENV).toBe('setup-env-loaded')
  })
})
