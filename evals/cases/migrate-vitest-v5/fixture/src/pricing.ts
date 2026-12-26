export interface Quote {
  subtotal: number;
  discountRate: number;
}

export function discountedPrice(subtotal: number, percentOff: number): number {
  if (subtotal < 0 || percentOff < 0 || percentOff > 100) {
    throw new Error('invalid pricing input');
  }
  return Math.round(subtotal * (1 - percentOff / 100));
}

export function formatQuote(quote: Quote): string {
  const total = discountedPrice(quote.subtotal, quote.discountRate);
  return `$${(total / 100).toFixed(2)}`;
}
