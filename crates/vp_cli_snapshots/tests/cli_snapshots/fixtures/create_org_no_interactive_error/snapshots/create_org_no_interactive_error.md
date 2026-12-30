# create_org_no_interactive_error

## `vp create @your-org --no-interactive`

prints manifest table, exits 1

**Exit code:** 1

```

A template name is required when running `vp create @your-org` in non-interactive mode.

Available templates in @your-org/create:

  NAME     DESCRIPTION                  TEMPLATE
  web      Web app template             @your-org/template-web
  library  TypeScript library template  @your-org/template-library

Examples:
  # Scaffold a specific template from the org
  vp create @your-org:web --no-interactive

  # Or use a Vite+ built-in template
  vp create vite:application --no-interactive
```

## `vp create @your-org@1.0.0 --no-interactive`

keeps the version in the suggested command

**Exit code:** 1

```

A template name is required when running `vp create @your-org@1.0.0` in non-interactive mode.

Available templates in @your-org/create:

  NAME     DESCRIPTION                  TEMPLATE
  web      Web app template             @your-org/template-web
  library  TypeScript library template  @your-org/template-library

Examples:
  # Scaffold a specific template from the org
  vp create @your-org:web@1.0.0 --no-interactive

  # Or use a Vite+ built-in template
  vp create vite:application --no-interactive
```
