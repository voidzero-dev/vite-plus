import { expect } from 'vitest';
export function checkBrowser(element) { expect(element).toHaveTextContent('partial'); }
