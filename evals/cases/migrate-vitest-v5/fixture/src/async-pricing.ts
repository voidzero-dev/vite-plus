import { discountedPrice } from './pricing';

export async function fetchDiscountedPrice(subtotal: number, percentOff: number): Promise<number> {
  return Promise.resolve(discountedPrice(subtotal, percentOff));
}
