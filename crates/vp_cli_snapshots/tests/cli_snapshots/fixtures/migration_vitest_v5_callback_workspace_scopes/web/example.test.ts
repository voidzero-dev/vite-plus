import { expect, vi } from 'vitest';
vi.mock('./dependency');
export function checkText(element) { expect(element).toHaveTextContent('partial'); }
test.sequential('works', () => { expect(1).toBe(1); });
