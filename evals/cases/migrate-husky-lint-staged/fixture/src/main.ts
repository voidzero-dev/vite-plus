import { greet } from './greet'

const app = document.querySelector<HTMLDivElement>('#app')

if (app) {
  app.textContent = greet('Vite+')
}
