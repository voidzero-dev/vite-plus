// The declaration generator infers the return type.
export function greet(name: string) {
  return { message: `Hello, ${name}`, length: name.length };
}
