# create_remote_package_manager_priority

## `VP_PACKAGE_MANAGER=pnpm@10.18.0 vp create vp-test-package-manager --no-interactive --no-agent --no-editor --no-git --no-hooks -- with-override --dev-engines npm@10.9.9`

`VP_PACKAGE_MANAGER` takes priority over the project, as in `vp install`

```
● pnpm@10.18.0 installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager with-override --dev-engines npm@10.9.9
◆ ✔ Created vite.config.ts in with-override/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded with-override
• Node <version>  pnpm <version>
→ Next: cd with-override && vp run
```

## `vpt print-file with-override/package.json`

```
{
  "name": "with-override",
  "private": true,
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "devEngines": {
    "packageManager": {
      "name": "npm",
      "version": "<version>",
      "onFail": "error"
    }
  }
}
```

## `vp create vp-test-package-manager --no-interactive --no-agent --no-editor --no-git --no-hooks -- with-lockfile --lockfile package-lock.json`

npm from PATH has no fixed version


## `vpt print-file with-lockfile/package.json`

the lockfile replaces the default package manager

```
{
  "name": "with-lockfile",
  "private": true,
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "devEngines": {
    "packageManager": {
      "name": "npm",
      "version": "<version>",
      "onFail": "download"
    }
  }
}
```

## `vp create vp-test-package-manager --package-manager pnpm --no-interactive --no-agent --no-editor --no-git --no-hooks -- with-option --lockfile package-lock.json`

the lockfile does not replace the package manager that the user selects

```
● pnpm@latest installing...
● pnpm@10.18.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager with-option --lockfile package-lock.json
◆ ✔ Created vite.config.ts in with-option/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded with-option
• Node <version>  pnpm <version>
→ Next: cd with-option && vp run
```

## `vpt print-file with-option/package.json`

```
{
  "name": "with-option",
  "private": true,
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "devEngines": {
    "packageManager": {
      "name": "pnpm",
      "version": "<version>",
      "onFail": "download"
    }
  }
}
```

## `vp create vp-test-package-manager --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks -- undeclared`

a project that selects nothing gets the package manager that ran the template

```
● npm@latest installing...
● npm@11.11.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-package-manager undeclared
◆ ✔ Created vite.config.ts in undeclared/vite.config.ts
● Formatting code...
● Code formatted
◇ Scaffolded undeclared
• Node <version>  npm <version>
→ Next: cd undeclared && vp run
```

## `vpt print-file undeclared/package.json`

```
{
  "name": "undeclared",
  "private": true,
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "devEngines": {
    "packageManager": {
      "name": "npm",
      "version": "<version>",
      "onFail": "download"
    }
  }
}
```
