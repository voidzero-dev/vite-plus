const routes = import.meta.glob<{ default: string }>('./routes/*.ts');
for (const [key, load] of Object.entries(routes)) {
  console.log(key, (await load()).default);
}
