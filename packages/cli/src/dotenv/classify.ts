// The first guess of `vp dotenv init` for each variable of a new schema: who may
// read it, and its type. The names are not enough. `MAX_TOKENS=4096` is no
// secret, and `DATABASE_URL=postgres://user:password@host/db` is one. So the
// rules also look at the values in the env files.

import { parseJsonObject } from '../utils/json-value.ts';

/** Who may read a variable. */
export type Exposure =
  /** A secret. Client code cannot read it, and varlock masks it in logs. */
  | 'sensitive'
  /** Client code can read it, and the build puts the value into the output. */
  | 'public'
  /** No secret, but no value for client code either. Server code reads it at run time. */
  | 'server'
  /** The rules cannot tell. */
  | 'unclear';

/** What a schema and the env files have for a variable. */
export interface VariableFacts {
  /** The values in the env files and in the example file, without empty ones. */
  values: ReadonlyArray<string>;
  /** Whether the schema has `@sensitive`, from the user or from the name rules of `varlock init`. */
  isMarkedSensitive: boolean;
  /** Whether the user marked it `@public`. */
  isMarkedPublic: boolean;
  /** The values of the variables with a public prefix. */
  publicValues: ReadonlyArray<string>;
}

/** The prefixes that Vite and the frameworks around it give to client code. */
const PUBLIC_PREFIX = /^(?:VITE|PUBLIC|NEXT_PUBLIC|NUXT_PUBLIC)_/;

/** Whether the name of a variable says that client code can read it. */
export function hasPublicPrefix(key: string): boolean {
  return PUBLIC_PREFIX.test(key);
}

const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/?#@\s]*:[^/?#@\s]+@/i;
// The fixed start of keys and tokens: Stripe, OpenAI, Anthropic, GitHub, GitLab, Slack, npm,
// SendGrid, Resend, AWS, Google, Supabase, Groq, Hugging Face, Replicate, xAI, Shopify,
// DigitalOcean, Notion, a PEM private key, and a JWT. A short start also needs the length of a
// key: `sk-SK` is a language, and `r8_unorm` is a texture format.
const SECRET_FORMAT =
  /^(?:(?:sk|rk)_(?:live|test)_|sk-\S{20}|gh[oprsu]_|github_pat_|glpat-|xox[abeprs]-|npm_[A-Za-z0-9]{30}|whsec_|SG\.|re_[A-Za-z0-9_]{20}|(?:AKIA|ASIA)[A-Z0-9]{16}$|GOCSPX-|sb_secret_|gsk_[A-Za-z0-9]{40}|hf_[A-Za-z0-9]{30}|r8_[A-Za-z0-9]{30}|xai-[A-Za-z0-9]{30}|shp(?:at|ss|ca)_[A-Fa-f0-9]{32}|dop_v1_[a-f0-9]{40}|ntn_[A-Za-z0-9]{30}|eyJ[\w-]+\.eyJ[\w-]+\.|https:\/\/hooks\.slack\.com\/services\/)|-----BEGIN [A-Z ]*PRIVATE KEY/;

/** Whether `value` is the JWT that Supabase makes for browsers, with the role `anon`. */
function isAnonKey(value: string): boolean {
  const payload = /^eyJ[\w-]+\.(eyJ[\w-]+)\./.exec(value)?.[1];
  try {
    return (
      payload !== undefined &&
      parseJsonObject(Buffer.from(payload, 'base64url').toString('utf8')).role === 'anon'
    );
  } catch {
    return false;
  }
}

/** Whether `value` is a secret, whatever the name of the variable. */
export function isSecretValue(value: string): boolean {
  return (URL_WITH_PASSWORD.test(value) || SECRET_FORMAT.test(value)) && !isAnonKey(value);
}

/** `key` in the form of `DB_PASSWORD`, also for `dbPassword` or `db.password`. */
function constantCase(key: string): string {
  return key
    .replaceAll(/([a-z\d])([A-Z])/g, '$1_$2')
    .replaceAll(/[.-]/g, '_')
    .toUpperCase();
}

// The last part of a name that names a secret, such as `DB_PASSWORD` or `SESSION_KEY_2`. The
// address of a database has a password in production, also when the local one has none.
const SECRET_NAME =
  /(?:^|_)(?:SECRETS?|PASS|PASSWD|PASSWORD|PGPASSWORD|PASSPHRASE|PASSCODE|PWD|PW|PIN|AUTH|TOKEN|PAT|CREDS?|CREDENTIALS?|SERVICE_ACCOUNT|PRIVATE|MNEMONIC|SALT|PEPPER|DSN|KEYS?|APIKEY|WEBHOOK|WEBHOOK_URL|CONNECTION_STRING|(?:DATABASE|DB|POSTGRES|PG|PRISMA|DIRECT|MYSQL|MONGO|MONGODB|REDIS|KV|AMQP|RABBITMQ)_UR[IL](?:_NON_POOLING)?)(?:_BASE64|_B64|_JSON|_\d+)?$/;
// The last part of a name that no value for a browser has. A key or a token can be for one.
const SERVER_SECRET_NAME =
  /(?:^|_)(?:SECRETS?|PASS|PASSWD|PASSWORD|PGPASSWORD|PASSPHRASE|PWD|CREDENTIALS?|(?:SECRET|SECRET_ACCESS|PRIVATE|SERVICE|SERVICE_ROLE|ADMIN|ADMIN_API)_(?:KEY|TOKEN)|CONNECTION_STRING)$/;

/** Whether the name of a variable says that its value is not for client code. */
export function hasSecretName(key: string): boolean {
  return SERVER_SECRET_NAME.test(constantCase(key));
}

/** Whether `varlock init` marks a variable `@sensitive`, because of a word in its name. */
function isMarkedByName(key: string): boolean {
  return /SECRET|API_KEY|PASSWORD|TOKEN|PRIVATE|CREDENTIALS/.test(key) && !/^VITE|PUBLIC/.test(key);
}

// A key that a service gives to browsers, such as `STRIPE_PUBLISHABLE_KEY`.
const BROWSER_KEY_NAME = /(?:^|_)(?:PUBLIC|PUBLISHABLE|SITE|ANON|CLIENT)_(?:KEY|TOKEN)$/;
// Settings that a platform, a CI service, or the shell of a developer gives. They differ between
// machines, so they are not for the build output.
const SERVER_NAME =
  /^(?:CI|TZ|HOST|DEBUG|LOG_LEVEL|CONTEXT|DEPLOY_URL|DEPLOY_PRIME_URL|VERCEL|VERCEL_(?:ENV|URL|REGION|GIT_\w+)|NETLIFY|CF_PAGES|CF_PAGES_\w+|GITHUB_(?:ACTIONS|REF|REF_NAME|HEAD_REF|SHA|REPOSITORY|RUN_ID)|GITLAB_CI|VITEST)$|(?:^|_)PORT$/;

const LOOPBACK_URL = /^(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

/** A secret is longer. A shorter text is also part of code, such as `info` or `localhost`. */
const SHORTEST_SECRET = 12;

/** Whether `value` is so short that other text can have it too. */
export function isShortValue(value: string): boolean {
  return value.length < SHORTEST_SECRET;
}

const BOOLEAN = /^(?:true|false)$/;
/** Another text that turns a setting on or off. */
const SWITCH = /^(?:yes|no|on|off|[01])$/;
/** A time such as `15m` or `7 d`, for a token that expires. */
const DURATION = /^\d+\s?(?:ms|s|m|h|d|w|y)$/;

/** Whether varlock reads `value` as a number, which has the same text. */
function isPlainNumber(value: string): boolean {
  return /^-?\d+(?:\.\d+)?$/.test(value) && String(Number(value)) === value;
}

/** The first guess who may read the variable `key`. */
export function classifyVariable(key: string, facts: VariableFacts): Exposure {
  const { values, publicValues } = facts;
  const name = constantCase(key);
  const all = (matches: (value: string) => boolean) => values.length > 0 && values.every(matches);
  if (facts.isMarkedPublic) {
    return 'public';
  }
  // Every other mark is from the user.
  if ((facts.isMarkedSensitive && !isMarkedByName(key)) || values.some(isSecretValue)) {
    return 'sensitive';
  }
  // Tools set `NODE_ENV`, and Vite puts it into client code.
  if (hasPublicPrefix(key) || key === 'NODE_ENV') {
    return 'public';
  }
  if (all((value) => BOOLEAN.test(value) || (SWITCH.test(value) && !hasSecretName(key)))) {
    return 'server';
  }
  if (SECRET_NAME.test(name) && !BROWSER_KEY_NAME.test(name)) {
    return 'sensitive';
  }
  // `varlock init` looks for words anywhere in a name, as in `TOKEN_LIMIT=4096`.
  if (facts.isMarkedSensitive && !all((value) => isPlainNumber(value) || DURATION.test(value))) {
    return 'sensitive';
  }
  const isNoSecret = (value: string) =>
    isShortValue(value) ||
    LOOPBACK_URL.test(value) ||
    publicValues.some((other) => other.includes(value));
  return SERVER_NAME.test(name) || all(isNoSecret) ? 'server' : 'unclear';
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** The types that `varlock init` guesses, and the values that each one accepts unchanged. */
const TYPES: ReadonlyMap<string, (value: string) => boolean> = new Map([
  ['boolean', (value: string) => BOOLEAN.test(value)],
  ['number', isPlainNumber],
  ['port', (value: string) => /^(?:0|[1-9]\d{0,4})$/.test(value) && Number(value) <= 65_535],
  ['url', (value: string) => /^https?:\/\//i.test(value) && URL.canParse(value)],
  ['email', (value: string) => EMAIL.test(value)],
]);

/** The last part of a name whose digits are a text. A later value can start with a zero. */
const TEXT_NAME = /(?:^|_)(?:ID|ZIP|POSTCODE|PHONE|PIN|CODE)$/;

/**
 * The type for the variable `key`, to which `varlock init` gave `guess`, or
 * `undefined` for none. `varlock init` guesses `url` from the name
 * `DATABASE_URL` alone, and `number` from `1.10`, which it then turns into `1.1`.
 *
 * varlock masks only text in logs, and rejects a number for an item with
 * `@sensitive`, so a secret gets `string` when a value is a number or a boolean.
 */
export function variableType(
  key: string,
  guess: string | undefined,
  values: ReadonlyArray<string>,
  isSecret: boolean,
): string | undefined {
  const accepts = guess === undefined ? undefined : TYPES.get(guess);
  // The user wrote every other type.
  if (guess !== undefined && accepts === undefined) {
    return guess;
  }
  if (isSecret && values.some((value) => BOOLEAN.test(value) || isPlainNumber(value))) {
    return 'string';
  }
  if (TEXT_NAME.test(constantCase(key)) && values.every((value) => /^\d+$/.test(value))) {
    return 'string';
  }
  if (accepts === undefined || values.length === 0) {
    return undefined;
  }
  if (values.every(accepts)) {
    return guess;
  }
  return guess === 'number' || guess === 'port' ? 'string' : undefined;
}
