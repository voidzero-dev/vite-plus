# command_dotenv_help

## `vp dotenv -h`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp dotenv <COMMAND> [OPTIONS]

Validate project environment variables against .env.schema, including values supplied by CI.

Options:
  -h, --help  Show this help message

Commands:
  init      Create .env.schema from the existing .env files
  check     Validate the .env files against .env.schema without printing values
  print     Print the resolved values, with sensitive values masked
  explain   Show how config items resolve, with sensitive values masked
  scan      Find plaintext copies of sensitive values in files
  exec      Run a command with the resolved environment
  encrypt   Encrypt a value with a key stored on this device
  lock      Require biometric authentication for the next decryption
  keychain  Manage the macOS Keychain items that keychain() reads (macOS only)

Examples:
  vp dotenv init
  vp dotenv check
  vp dotenv print --format json
  vp dotenv scan --staged
  vp dotenv exec -- node scripts/seed.ts
  vp dotenv encrypt --file .env.local

Documentation: https://viteplus.dev/guide/dotenv
```

## `vp dotenv print --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp dotenv print [OPTIONS]

Print the resolved values, with sensitive values masked

Options:
  --env <name>       Environment to load, such as production (@currentEnv takes priority)
  --mode <name>      Vite mode for viteMode() in .env.schema, as in vp build --mode
  --format <format>  Output format
  --reveal           Print sensitive values in plaintext
  -h, --help         Show this help message

Documentation: https://viteplus.dev/guide/dotenv
```

## `vp help dotenv`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp dotenv <COMMAND> [OPTIONS]

Validate project environment variables against .env.schema, including values supplied by CI.

Options:
  -h, --help  Show this help message

Commands:
  init      Create .env.schema from the existing .env files
  check     Validate the .env files against .env.schema without printing values
  print     Print the resolved values, with sensitive values masked
  explain   Show how config items resolve, with sensitive values masked
  scan      Find plaintext copies of sensitive values in files
  exec      Run a command with the resolved environment
  encrypt   Encrypt a value with a key stored on this device
  lock      Require biometric authentication for the next decryption
  keychain  Manage the macOS Keychain items that keychain() reads (macOS only)

Examples:
  vp dotenv init
  vp dotenv check
  vp dotenv print --format json
  vp dotenv scan --staged
  vp dotenv exec -- node scripts/seed.ts
  vp dotenv encrypt --file .env.local

Documentation: https://viteplus.dev/guide/dotenv
```
