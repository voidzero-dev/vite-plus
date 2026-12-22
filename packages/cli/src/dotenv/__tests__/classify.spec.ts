import { describe, expect, it } from 'vitest';

import type { Exposure } from '../classify.ts';
import {
  classifyVariable,
  hasSecretName,
  isSecretValue,
  variableType as typeOfVariable,
} from '../classify.ts';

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

  it('follows the mark of varlock, but not for a number or a duration', () => {
    expect(classify('TOKEN_LIMIT', ['4096'], { sensitive: true })).toBe('server');
    // varlock rejects a secret of 2 characters.
    expect(classify('ACCESS_TOKEN_EXPIRY', ['1d', '15 m'], { sensitive: true })).toBe('server');
    expect(classify('TOKEN_HEADER', ['x-auth'], { sensitive: true })).toBe('sensitive');
    expect(classify('TOKEN_HEADER', [], { sensitive: true })).toBe('sensitive');
  });

  it('keeps the mark of the user, whatever the value is', () => {
    // `varlock init` marks no variable with such a name.
    expect(classify('MAX_USERS', ['40'], { sensitive: true })).toBe('sensitive');
    expect(classify('VITE_FLAG', ['true'], { sensitive: true })).toBe('sensitive');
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

/** The type of a variable whose name says nothing about it. */
function variableType(guess: string | undefined, values: Array<string>, isSecret: boolean) {
  return typeOfVariable('SETTING', guess, values, isSecret);
}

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

  it('reads the digits of an ID or a code as text', () => {
    // varlock removes the zero at the start of a later value from a number.
    for (const key of ['VITE_APP_ID', 'appId', 'ZIP', 'COUNTRY_CODE', 'SUPPORT_PHONE']) {
      expect(typeOfVariable(key, 'number', ['123456'], false), key).toBe('string');
      expect(typeOfVariable(key, undefined, [], false), key).toBe('string');
      expect(typeOfVariable(key, undefined, ['1'], false), key).toBe('string');
      expect(typeOfVariable(key, undefined, ['abc'], false), key).toBeUndefined();
    }
    expect(typeOfVariable('MAX_FILE_SIZE', 'number', ['10737418240'], false)).toBe('number');
  });

  it('keeps a type that the user wrote', () => {
    expect(variableType('enum(a, b)', ['c'], true)).toBe('enum(a, b)');
  });
});
