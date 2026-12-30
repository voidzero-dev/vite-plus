for (const file of ['missing.ts', 'blocked.ts']) {
  try {
    await import(`./${file}`);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    console.log(`${file}: ${code}: ${message.split(" '")[0]}`);
  }
}
