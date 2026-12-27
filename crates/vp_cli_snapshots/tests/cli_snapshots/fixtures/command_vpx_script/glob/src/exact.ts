import written from './pages/hello.js';

const pages = import.meta.glob(['./pages/**/*.{js,ts}', '!**/__tests__'], { import: 'default' });
for (const [key, load] of Object.entries(pages)) {
  console.log(key, 'loads', await load());
}
console.log('A written import of ./pages/hello.js loads', written);
