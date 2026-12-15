import { isEven, sum } from './math'

const total = sum([1, 2, 3, 4])
const app = document.querySelector<HTMLDivElement>('#app')

if (app) {
  app.textContent = `Total: ${total} (${isEven(total) ? 'even' : 'odd'})`
}
