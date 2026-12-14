// `node --test` reporter that writes one JSON line per top-level test, so the
// runner can record each check of an EVAL.ts file.

import { inspect } from 'node:util';

interface TestEvent {
  type: string;
  data?: {
    name?: unknown;
    nesting?: unknown;
    details?: { duration_ms?: unknown; type?: unknown; error?: unknown };
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    // node:test wraps the thrown error; the assertion is in `cause`.
    return error.cause instanceof Error ? error.cause.message : error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return error === undefined || error === null ? '' : inspect(error);
}

export default async function* jsonReporter(source: AsyncIterable<TestEvent>) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') {
      continue;
    }
    const data = event.data ?? {};
    if (data.nesting !== 0 || data.details?.type === 'suite') {
      continue;
    }
    const passed = event.type === 'test:pass';
    yield `${JSON.stringify({
      name: String(data.name),
      status: passed ? 'pass' : 'fail',
      durationMs: data.details?.duration_ms,
      ...(!passed && { error: errorMessage(data.details?.error) }),
    })}\n`;
  }
}
