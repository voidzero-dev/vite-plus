import { describe, expect, it } from 'vitest';

import type { Exposure } from '../classify.ts';
import { classifyVariable, hasSecretName, isSecretValue } from '../classify.ts';

const HEX = '5f2a9c1b7d3e8a604c5f2a9c1b7d3e8a';

function classify(key: string, values: Array<string>): Exposure {
  return classifyVariable(key, {
    values,
    publicPrefixes: ['REACT_APP_'],
    publicValues: ['https://api.example.com/v1'],
  });
}

describe('classifyVariable', () => {
  it.each<[string, Array<string>, Exposure]>([
    // The name says it.
    ['VITE_API_URL', ['https://api.example.com'], 'public'],
    ['NEXT_PUBLIC_NAME', ['demo'], 'public'],
    ['REACT_APP_REF', [HEX], 'public'],
    ['NODE_ENV', ['production'], 'public'],
    ['DB_PASSWORD', ['hunter2'], 'sensitive'],
    ['SESSION_KEY_2', [], 'sensitive'],
    ['TS_AUTHKEY', [], 'sensitive'],
    ['DATABASE_URL', [], 'sensitive'],
    ['REDIS_URL', ['redis://localhost:6379'], 'sensitive'],
    ['PORT', ['3000'], 'server'],
    ['API_PORT', [], 'server'],
    ['LOG_LEVEL', [], 'server'],
    // A key that a service gives to browsers has no prefix here, so the user decides.
    ['STRIPE_PUBLISHABLE_KEY', ['pk_live_51H8x9k2eZvKYlo2C'], 'unclear'],
    // A name can have another form.
    ['db_password', ['hunter2'], 'sensitive'],
    ['smtpPass', ['hunter2'], 'sensitive'],
    ['database__connection__password', ['hunter2'], 'sensitive'],
    ['db.password', ['hunter2'], 'sensitive'],
    ['DB_PW', ['hunter2'], 'sensitive'],
    ['PGPASSWORD', ['hunter2'], 'sensitive'],
    ['REDIS_AUTH', ['hunter2'], 'sensitive'],
    ['ADMIN_PIN', ['1234'], 'sensitive'],
    ['DIRECT_URL', [], 'sensitive'],
    ['POSTGRES_URL_NON_POOLING', [], 'sensitive'],
    ['serverPort', ['3000'], 'server'],
    // The value says more than the name.
    ['VITE_STRIPE', ['sk_live_51H8x9k2eZvKYlo2C'], 'sensitive'],
    ['BACKEND', ['https://user:password@example.com'], 'sensitive'],
    ['USE_API_KEY', ['true', 'false'], 'server'],
    ['USE_AUTH', ['1'], 'server'],
    ['ENABLE_BASIC_AUTH', ['yes', 'off'], 'server'],
    // Not for a name that says it: the value of production is another one.
    ['DB_PASSWORD', ['1'], 'sensitive'],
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

  it('reads the name without the environment at its end', () => {
    expect(classify('DB_PASSWORD_PROD', ['87654322'])).toBe('sensitive');
    expect(classify('STRIPE_KEY_LIVE', [])).toBe('sensitive');
    expect(classify('apiPortDev', [])).toBe('server');
    // A key for browsers, also for tests.
    expect(classify('STRIPE_PUBLISHABLE_KEY_TEST', [HEX])).toBe('unclear');
  });

  it('takes the word for a secret at another place in a name, but not for a setting', () => {
    expect(classify('TOKEN_HEADER', ['x-auth'])).toBe('sensitive');
    expect(classify('TOKEN_HEADER', [])).toBe('sensitive');
    expect(classify('SECRET_NAME', [HEX])).toBe('sensitive');
    expect(classify('TOKENIZER_API_KEY', ['cl100k_base'])).toBe('sensitive');
    expect(classify('TOKENIZER_MODEL', ['cl100k_base'])).toBe('server');
    expect(classify('WEAVIATE_TOKENIZATION', ['word'])).toBe('server');
    expect(classify('TOKEN_LIMIT', ['4096'])).toBe('server');
    // varlock rejects a secret of 2 characters.
    expect(classify('ACCESS_TOKEN_EXPIRY', ['1d', '15 m'])).toBe('server');
    expect(classify('JWT_TOKEN_TYPE', ['Bearer'])).toBe('server');
    expect(classify('PASSWORD_HASHER', ['argon2', 'bcrypt'])).toBe('server');
    // The last word says nothing about a long value.
    expect(classify('TOKEN_TYPE', [HEX])).toBe('sensitive');
    expect(classify('TOKEN_TYPE', [])).toBe('sensitive');
  });
});

describe('hasSecretName', () => {
  it('knows the names that no value for a browser has', () => {
    for (const key of [
      'VITE_APP_SECRET',
      'VITE_DB_PASSWORD',
      'VITE_SUPABASE_SERVICE_ROLE_KEY',
      'VITE_AWS_SECRET_ACCESS_KEY',
      'VITE_ALGOLIA_ADMIN_API_KEY',
    ]) {
      expect(hasSecretName(key), key).toBe(true);
    }
    for (const key of ['VITE_MAPS_API_KEY', 'VITE_MAPBOX_TOKEN', 'VITE_SECRET_SANTA_URL']) {
      expect(hasSecretName(key), key).toBe(false);
    }
  });
});

/** A part of a JWT. */
function encoded(data: object): string {
  return Buffer.from(JSON.stringify(data)).toString('base64url');
}

/** A JWT with the `role` that Supabase puts into its keys. */
function supabaseKey(role: string): string {
  return `${encoded({ alg: 'HS256' })}.${encoded({ iss: 'supabase', role })}.${HEX}`;
}

describe('the keys of Supabase', () => {
  it('are secrets, apart from the one for browsers', () => {
    expect(classify('VITE_SUPABASE_ANON_KEY', [supabaseKey('anon')])).toBe('public');
    expect(classify('VITE_SUPABASE_KEY', [supabaseKey('service_role')])).toBe('sensitive');
    expect(classify('VITE_SUPABASE_KEY', [`sb_secret_${HEX}`])).toBe('sensitive');
    expect(classify('VITE_SUPABASE_KEY', [`sb_publishable_${HEX}`])).toBe('public');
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
      `gsk_${HEX}${HEX}`,
      `hf_${HEX}`,
      `r8_${HEX}`,
      `xai-${HEX}`,
      `shpat_${HEX}`,
      `dop_v1_${HEX}${HEX}`,
      `ntn_${HEX}`,
    ]) {
      expect(isSecretValue(value), value).toBe(true);
    }
    for (const value of [
      '',
      'pk_live_1234',
      'https://example.com/a:b@c',
      'user@example.com',
      // A language, and a texture format.
      'sk-SK',
      'r8_unorm',
    ]) {
      expect(isSecretValue(value), value).toBe(false);
    }
  });
});
