export function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

export function isEven(value: number): boolean {
  return value % 2 === 0
}
