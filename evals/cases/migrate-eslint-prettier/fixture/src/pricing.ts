import type { LineItem } from './types'

const DISCOUNTS: Record<string, number> = {
  SAVE10: 0.1,
  SAVE20: 0.2
}

export function subtotal(items: LineItem[]): number {
  return items.reduce((total, item) => total + item.price * item.quantity, 0)
}

export function formatCurrency(amount: number): string {
  return `$${amount.toFixed(2)}`
}

export async function loadDiscount(code: string): Promise<number> {
  const rate = await Promise.resolve(DISCOUNTS[code] ?? 0)
  return rate
}
