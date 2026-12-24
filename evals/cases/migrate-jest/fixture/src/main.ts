import { sumTax } from '@/calculator'

import { logoHref } from './logo'

const el = document.querySelector('#app')
if (el) {
  el.textContent = `${sumTax(100, 0.2)}:${logoHref}`
}
