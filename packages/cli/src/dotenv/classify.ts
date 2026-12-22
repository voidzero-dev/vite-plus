// The first guess of `vp dotenv init` who may read each variable of a new schema.
// The names are not enough. `MAX_TOKENS=4096` is no secret, and
// `BACKEND=https://user:password@example.com` is one. So the rules also look at
// the values in the env files.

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

/** What the project and its env files say about a variable. */
export interface VariableFacts {
  /** The values in the env files and in the example files, without empty ones. */
  values: ReadonlyArray<string>;
  /** The prefixes of the variables that the client code of the project reads. */
  publicPrefixes: ReadonlyArray<string>;
  /** The values of the variables with a public prefix. */
  publicValues: ReadonlyArray<string>;
}

/** The prefixes that Vite and the frameworks around it give to client code. */
const COMMON_PUBLIC_PREFIXES = ['VITE_', 'PUBLIC_', 'NEXT_PUBLIC_', 'NUXT_PUBLIC_'];

/**
 * The name behind the prefix that makes a variable public, or `undefined` without
 * such a prefix. A project can have other `prefixes`.
 */
export function withoutPublicPrefix(
  key: string,
  prefixes: ReadonlyArray<string>,
): string | undefined {
  const prefix = [...COMMON_PUBLIC_PREFIXES, ...prefixes].find((start) => key.startsWith(start));
  return prefix === undefined ? undefined : key.slice(prefix.length);
}

/** Whether the name of a variable says that client code can read it. */
export function hasPublicPrefix(key: string, prefixes: ReadonlyArray<string>): boolean {
  return withoutPublicPrefix(key, prefixes) !== undefined;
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

/** The end of a name that says for which environment the variable is. */
const ENVIRONMENT =
  /(?<=[A-Z\d])_(?:PROD|PRODUCTION|DEV|DEVELOPMENT|STAGING|STAGE|TEST|LOCAL|LIVE)$/;

/**
 * `key` in the form of `DB_PASSWORD`, also for `dbPassword`, `db.password`, or
 * `DB_PASSWORD_PROD`.
 */
export function ruleName(key: string): string {
  return key
    .replaceAll(/([a-z\d])([A-Z])/g, '$1_$2')
    .replaceAll(/[.-]/g, '_')
    .toUpperCase()
    .replace(ENVIRONMENT, '');
}

// The last part of a name that names a secret, such as `DB_PASSWORD` or `SESSION_KEY_2`. The
// address of a database has a password in production, also when the local one has none.
const SECRET_NAME =
  /(?:^|_)(?:SECRETS?|(?:DB|PG|SMTP|USER)?PASS|PASSWD|PASSWORD|PGPASSWORD|PASSPHRASE|PASSCODE|PWD|PW|PIN|AUTH|TOKEN|PAT|CREDS?|CREDENTIALS?|SERVICE_ACCOUNT|PRIVATE|MNEMONIC|SALT|PEPPER|DSN|(?:API|AUTH|ACCESS|SECRET|PRIVATE)?KEYS?|WEBHOOK|WEBHOOK_URL|CONNECTION_STRING|(?:DATABASE|DB|POSTGRES|PG|PRISMA|DIRECT|MYSQL|MONGO|MONGODB|REDIS|KV|AMQP|RABBITMQ)_UR[IL](?:_NON_POOLING)?)(?:_BASE64|_B64|_JSON|_\d+)?$/;
// The last part of a name that no value for a browser has. A key or a token can be for one.
const SERVER_SECRET_NAME =
  /(?:^|_)(?:SECRETS?|(?:DB|PG|SMTP|USER)?PASS|PASSWD|PASSWORD|PGPASSWORD|PASSPHRASE|PWD|CREDENTIALS?|(?:SECRET|SECRET_ACCESS|PRIVATE|SERVICE|SERVICE_ROLE|ADMIN|ADMIN_API)_(?:KEY|TOKEN)|CONNECTION_STRING)$/;

/** Whether the name of a variable says that its value is not for client code. */
export function hasSecretName(key: string): boolean {
  return SERVER_SECRET_NAME.test(ruleName(key));
}

// A word that names a secret, also when another word follows, as in `SECRET_NAME`. It counts only
// when the values do not say otherwise.
const SECRET_WORD = /SECRET|API_KEY|PASSWORD|TOKEN(?!I[SZ])|PRIVATE|CREDENTIALS/;

/** The last word of a setting whose values are short words, as in `TOKEN_TYPE=Bearer`. */
const SETTING_NAME = /_(?:TYPE|PROVIDER|ALGORITHM|DRIVER|TRANSPORT|HASHER|STRATEGY)$/;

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

/** Whether varlock reads `value` as a boolean. */
export function isBoolean(value: string): boolean {
  return value === 'true' || value === 'false';
}

/** Another text that turns a setting on or off. */
const SWITCH = /^(?:yes|no|on|off|[01])$/;
/** A time such as `15m` or `7 d`, for a token that expires. */
const DURATION = /^\d+\s?(?:ms|s|m|h|d|w|y)$/;

/** Whether varlock reads `value` as a number, which has the same text. */
export function isPlainNumber(value: string): boolean {
  return /^-?\d+(?:\.\d+)?$/.test(value) && String(Number(value)) === value;
}

/** The first guess who may read the variable `key`. */
export function classifyVariable(key: string, facts: VariableFacts): Exposure {
  const { values, publicPrefixes, publicValues } = facts;
  const name = ruleName(key);
  const all = (matches: (value: string) => boolean) => values.length > 0 && values.every(matches);
  if (values.some(isSecretValue)) {
    return 'sensitive';
  }
  // Tools set `NODE_ENV`, and Vite puts it into client code.
  if (hasPublicPrefix(key, publicPrefixes) || key === 'NODE_ENV') {
    return 'public';
  }
  if (all((value) => isBoolean(value) || (SWITCH.test(value) && !hasSecretName(key)))) {
    return 'server';
  }
  if (!BROWSER_KEY_NAME.test(name)) {
    if (SECRET_NAME.test(name)) {
      return 'sensitive';
    }
    const isSetting =
      all((value) => isPlainNumber(value) || DURATION.test(value)) ||
      (SETTING_NAME.test(name) && all(isShortValue));
    if (SECRET_WORD.test(name) && !isSetting) {
      return 'sensitive';
    }
  }
  const isNoSecret = (value: string) =>
    isShortValue(value) ||
    LOOPBACK_URL.test(value) ||
    publicValues.some((other) => other.includes(value));
  return SERVER_NAME.test(name) || all(isNoSecret) ? 'server' : 'unclear';
}
