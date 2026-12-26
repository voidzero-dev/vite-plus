import { describe, expect, it } from 'vitest'

import { formatCurrency, loadDiscount, subtotal } from './pricing'

describe('pricing', () => {
  it('computes subtotal and formats currency', () => {
    const total = subtotal([
      { name: 'Notebook', price: 12, quantity: 2 },
      { name: 'Pen', price: 3, quantity: 4 }
    ])
    expect(total).toBe(36)
    expect(formatCurrency(total)).toBe('$36.00')
  })

  it('loads known and unknown discount codes', async () => {
    expect(await loadDiscount('SAVE10')).toBe(0.1)
    expect(await loadDiscount('NONE')).toBe(0)
  })
})
