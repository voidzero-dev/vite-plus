import { expect } from 'vitest';
export function checkAccount(element) {
  expect(element).toHaveTextContent('Could not save your display name.');
  expect(element).toHaveTextContent('Could not save your display name.');
  expect(element).toHaveTextContent('Could not load profile information.');
}
