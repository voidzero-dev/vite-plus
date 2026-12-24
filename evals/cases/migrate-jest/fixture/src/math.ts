export function add(a: number, b: number): number {
  return a + b
}

export function isPositive(n: number): boolean {
  return n > 0
}

export function retryDelay(attempt: number): number {
  return attempt * 1000
}
