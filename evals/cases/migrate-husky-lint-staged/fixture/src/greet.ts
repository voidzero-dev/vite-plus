export function greet(name: string): string {
  const trimmed = name.trim()
  return isNonEmpty(trimmed) ? `Hello, ${trimmed}!` : 'Hello, world!'
}

export function isNonEmpty(value: string): boolean {
  return value.trim().length > 0
}
