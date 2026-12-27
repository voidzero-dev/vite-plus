export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  return url.endsWith('/format.ts')
    ? { ...result, source: String(result.source).replace('unknown', result.format) }
    : result;
}
