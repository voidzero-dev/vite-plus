try {
  console.log('later', require('./later.js').value);
} catch {
  console.log('later missing');
}
