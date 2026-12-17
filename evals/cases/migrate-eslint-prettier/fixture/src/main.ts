import { formatCurrency, loadDiscount, subtotal } from './pricing'

const items = [
  { name: 'Notebook', price: 12, quantity: 2 },
  { name: 'Pen', price: 3, quantity: 4 }
]

async function render(): Promise<void> {
  const discount = await loadDiscount('SAVE10')
  const total = subtotal(items) * (1 - discount)
  const app = document.querySelector<HTMLDivElement>('#app')
  if (app) {
    app.textContent = `Total: ${formatCurrency(total)}`
  }
}

void render()
