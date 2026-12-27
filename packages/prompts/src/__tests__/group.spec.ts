import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import type { confirm, text } from '../index.ts';
import { CANCEL_SYMBOL, group, isCancel } from '../index.ts';

// Prompts with a fixed answer keep the public prompt types without a terminal.
const answerText = (value: string | typeof CANCEL_SYMBOL): ReturnType<typeof text> =>
  Promise.resolve(value);
const answerConfirm = (value: boolean | typeof CANCEL_SYMBOL): ReturnType<typeof confirm> =>
  Promise.resolve(value);

const askOrThrow = (ok: boolean | typeof CANCEL_SYMBOL) =>
  group(
    { name: () => answerText('app'), ok: () => answerConfirm(ok) },
    {
      onCancel: ({ results }) => {
        throw new Error(`canceled after ${results.name}`);
      },
    },
  );
const askOrExit = () =>
  group({ ok: () => answerConfirm(true) }, { onCancel: () => process.exit(1) });

describe('group', () => {
  it('returns every answer and passes the earlier ones to each prompt', async () => {
    const seen = vi.fn<(results: object) => void>();
    const answers = await group<{
      name: string | typeof CANCEL_SYMBOL;
      ok: boolean | typeof CANCEL_SYMBOL;
    }>({
      name: () => answerText('app'),
      ok: ({ results }) => {
        expectTypeOf(results.name).toEqualTypeOf<string | undefined>();
        seen({ ...results });
        return answerConfirm(false);
      },
    });

    expectTypeOf(answers).toEqualTypeOf<{ name: string; ok: boolean } | typeof CANCEL_SYMBOL>();
    expect(answers).toEqual({ name: 'app', ok: false });
    expect(seen).toHaveBeenCalledExactlyOnceWith({ name: 'app' });
  });

  it('stops at a cancellation and returns the cancel symbol without onCancel', async () => {
    const last = vi.fn<() => ReturnType<typeof text>>(() => answerText('unused'));
    const answers = await group({
      name: () => answerText('app'),
      ok: () => answerConfirm(CANCEL_SYMBOL),
      last,
    });

    expect(answers).toBe(CANCEL_SYMBOL);
    expect(last).not.toHaveBeenCalled();
    if (!isCancel(answers)) {
      expectTypeOf(answers).toEqualTypeOf<{ name: string; ok: boolean; last: string }>();
    }
  });

  it('passes only the earlier answers to onCancel and then returns the cancel symbol', async () => {
    const canceled = vi.fn<(results: object) => void>();
    const last = vi.fn<() => ReturnType<typeof text>>(() => answerText('unused'));
    const answers = await group(
      {
        name: () => answerText('app'),
        ok: () => answerConfirm(CANCEL_SYMBOL),
        last,
      },
      {
        onCancel: ({ results }) => {
          expectTypeOf(results).toEqualTypeOf<{ name?: string; ok?: boolean; last?: string }>();
          canceled(results);
        },
      },
    );

    expectTypeOf(answers).toEqualTypeOf<
      { name: string; ok: boolean; last: string } | typeof CANCEL_SYMBOL
    >();
    expect(answers).toBe(CANCEL_SYMBOL);
    expect(canceled).toHaveBeenCalledExactlyOnceWith({ name: 'app' });
    expect(last).not.toHaveBeenCalled();
  });

  it('returns only answers when onCancel never returns', async () => {
    expectTypeOf(askOrThrow).returns.resolves.toEqualTypeOf<{ name: string; ok: boolean }>();
    expectTypeOf(askOrExit).returns.resolves.toEqualTypeOf<{ ok: boolean }>();
    await expect(askOrThrow(true)).resolves.toEqual({ name: 'app', ok: true });
    await expect(askOrThrow(CANCEL_SYMBOL)).rejects.toThrow('canceled after app');
  });

  it('types and returns undefined for a skipped prompt', async () => {
    const skip = true;
    const answers = await group({
      name: () => (skip ? undefined : answerText('unused')),
      last: () => answerText('done'),
    });

    expectTypeOf(answers).toEqualTypeOf<
      { name: string | undefined; last: string } | typeof CANCEL_SYMBOL
    >();
    expect(answers).toEqual({ name: undefined, last: 'done' });
  });

  it('lets a prompt skip itself based on an earlier answer', async () => {
    const answers = await group(
      {
        ok: () => answerConfirm(false),
        name: ({ results }) => (results.ok ? answerText('unused') : undefined),
      },
      { onCancel: () => {} },
    );

    expect(answers).toEqual({ ok: false, name: undefined });
  });

  it('requires undefined in an explicit answer type to skip a prompt', async () => {
    // @ts-expect-error -- The answer type does not include undefined.
    await group<{ ok: boolean }>({ ok: () => undefined });
    const answers = await group<{ ok: boolean | undefined }>({ ok: () => undefined });

    expect(answers).toEqual({ ok: undefined });
  });
});
