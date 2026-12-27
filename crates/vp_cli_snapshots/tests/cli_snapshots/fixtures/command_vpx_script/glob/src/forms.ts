// Each form of `import.meta.glob` that `vpx` expands.
console.log('forms.ts runs');

const lazy = import.meta.glob<{ default: unknown }>(['./routes/**/*.(ts|tsx)', '!**/*.test.ts']);
console.log('lazy', Object.keys(lazy));
console.log('lazy value', (await lazy['./routes/health.ts']()).default);

const eager = import.meta.glob('./hooks/*.ts', { eager: true });
console.log('eager', eager);

const named = import.meta.glob('./hooks/*.ts', { eager: true, import: 'name' });
console.log('import', named);

const based = import.meta.glob('./*.ts', { base: './routes', import: 'default' });
console.log('base', Object.keys(based), await based['./health.ts']());

console.log('exhaustive', Object.keys(import.meta.glob('./routes/*.ts', { exhaustive: true })));
console.log('ignore case', Object.keys(import.meta.glob('./routes/H*.ts', { caseSensitive: false })));
console.log('no match', import.meta.glob('./missing/*.ts'));
