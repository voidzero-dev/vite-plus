import { expect, test } from 'vitest';

test('renders a badge into the document', () => {
  const el = document.createElement('span');
  el.className = 'badge is-active';
  el.textContent = 'Save 25%';
  document.body.appendChild(el);

  expect(el).toBeInTheDocument();
  expect(el).toHaveClass('badge');
  expect(el).toHaveTextContent('Save 25%');
  expect(el).toHaveTextContent(/25%/);
  document.body.removeChild(el);
});
