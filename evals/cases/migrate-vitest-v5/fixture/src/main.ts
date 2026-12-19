import { formatQuote } from './pricing';

document.querySelector('#app')!.textContent = formatQuote({ subtotal: 2000, discountRate: 25 });
