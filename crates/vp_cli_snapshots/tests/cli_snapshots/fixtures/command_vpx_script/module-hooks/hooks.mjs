export async function load(url, context, nextLoad) {
  if (url.endsWith('/blocked.ts')) {
    throw Object.assign(new Error('blocked by the hook'), { code: 'ERR_BLOCKED' });
  }
  const result = await nextLoad(url, context);
  if (url.endsWith('/message.ts')) {
    return { ...result, source: String(result.source).replace('the file', 'the hook') };
  }
  return result;
}
