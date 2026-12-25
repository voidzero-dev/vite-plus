try {
  require('./quoted-field.ts');
} catch (error) {
  console.log((error as Error).message);
}
