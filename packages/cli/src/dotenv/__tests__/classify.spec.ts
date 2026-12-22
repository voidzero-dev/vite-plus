import { describe, expect, it } from 'vitest';

import type { Exposure } from '../classify.ts';
import { classifyVariable, isSecretValue, variableType } from '../classify.ts';

const HEX = '5f2a9c1b7d3e8a604c5f2a9c1b7d3e8a';

function classify(key: string, values: Array<string>, marks: { sensitive?: true } = {}): Exposure {
  return classifyVariable(key, {
    values,
    isMarkedSensitive: marks.sensitive === true,
    isMarkedPublic: false,
    publicValues: ['https://api.example.com/v1'],
  });
}

describe('classifyVariable', () => {
  it.each<[string, Array<string>, Exposure]>([
    // The name says it.
    ['VITE_API_URL', ['https://api.example.com'], 'public'],
    ['NEXT_PUBLIC_NAME', ['demo'], 'public'],
    ['NODE_ENV', ['production'], 'public'],
    ['DB_PASSWORD', ['hunter2'], 'sensitive'],
    ['SESSION_KEY_2', [], 'sensitive'],
    ['DATABASE_URL', [], 'sensitive'],
    ['REDIS_URL', ['redis://localhost:6379'], 'sensitive'],
    ['PORT', ['3000'], 'server'],
    ['API_PORT', [], 'server'],
    ['LOG_LEVEL', [], 'server'],
    // A key that a service gives to browsers has no prefix here, so the user decides.
    ['STRIPE_PUBLISHABLE_KEY', ['pk_live_51H8x9k2eZvKYlo2C'], 'unclear'],
    // The value says more than the name.
    ['VITE_STRIPE', ['sk_live_51H8x9k2eZvKYlo2C'], 'sensitive'],
    ['BACKEND', ['https://user:password@example.com'], 'sensitive'],
    ['USE_API_KEY', ['true', 'false'], 'server'],
    ['REGION', ['eu-west-1'], 'server'],
    ['CALLBACK', ['http://localhost:3000/callback'], 'server'],
    ['API_URL', ['https://api.example.com'], 'server'],
    ['CLIENT_REF', [HEX], 'unclear'],
    ['ACCOUNT', [], 'unclear'],
    // One value is enough for a secret, but not for a setting.
    ['REGION', ['eu-west-1', HEX], 'unclear'],
    ['BACKEND', ['localhost', 'postgres://user:password@db/app'], 'sensitive'],
  ])('%s=%s is %s', (key, values, exposure) => {
    expect(classify(key, values)).toBe(exposure);
  });

  it('follows the mark of varlock, but not for a number', () => {
    expect(classify('TOKEN_LIMIT', ['4096'], { sensitive: true })).toBe('server');
    expect(classify('AUTH_HEADER', ['x-auth'], { sensitive: true })).toBe('sensitive');
    expect(classify('AUTH_HEADER', [], { sensitive: true })).toBe('sensitive');
  });
});

describe('isSecretValue', () => {
  it('knows the formats of keys and tokens', () => {
    for (const value of [
      'sk-proj-abcdefghijklmnop',
      `ghp_${HEX}`,
      'AKIAIOSFODNN7EXAMPLE',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
      '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----',
      'https://hooks.slack.com/services/T0/B0/abc',
      'redis://:password@cache:6379',
    ]) {
      expect(isSecretValue(value), value).toBe(true);
    }
    for (const value of ['', 'pk_live_1234', 'https://example.com/a:b@c', 'user@example.com']) {
      expect(isSecretValue(value), value).toBe(false);
    }
  });
});

describe('variableType', () => {
  it('keeps a guess that every value fits', () => {
    expect(variableType('port', ['3000', '8080'], false)).toBe('port');
    expect(variableType('boolean', ['true'], false)).toBe('boolean');
    expect(variableType('url', ['https://example.com'], false)).toBe('url');
    expect(variableType('email', ['a@example.com'], false)).toBe('email');
    expect(variableType('number', ['-1.5'], false)).toBe('number');
  });

  it('drops a guess that rejects or changes a value', () => {
    // `varlock init` guesses `url` from the name, and `number` from text that it then changes.
    expect(variableType('url', ['postgres://db/app'], false)).toBeUndefined();
    expect(variableType('email', ['no address'], false)).toBeUndefined();
    expect(variableType('port', ['0080'], false)).toBe('string');
    for (const value of ['1.10', '1e5', '007', '12345678901234567890']) {
      expect(variableType('number', [value], false), value).toBe('string');
    }
  });

  it('drops a guess without a value to check it with', () => {
    expect(variableType('url', [], false)).toBeUndefined();
    expect(variableType(undefined, [], true)).toBeUndefined();
  });

  it('reads a secret that looks like a number as text', () => {
    expect(variableType('number', ['123456789012'], true)).toBe('string');
    expect(variableType(undefined, ['1234'], true)).toBe('string');
    expect(variableType(undefined, ['abc'], true)).toBeUndefined();
  });

  it('keeps a type that the user wrote', () => {
    expect(variableType('enum(a, b)', ['c'], true)).toBe('enum(a, b)');
  });
});
