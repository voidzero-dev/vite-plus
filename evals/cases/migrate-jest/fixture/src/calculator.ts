import { add } from '@/math'

export function sumTax(subtotal: number, rate: number): number {
  return add(subtotal, Math.round(subtotal * rate))
}
