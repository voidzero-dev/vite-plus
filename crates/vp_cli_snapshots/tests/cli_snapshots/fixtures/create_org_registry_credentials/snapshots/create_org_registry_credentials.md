# create_org_registry_credentials

A scope registry URL with credentials must not print the token. Node's fetch rejects such URLs before sending a request, so this case makes no network request.

## `npm_config_@your-org:registry=https://user@example.com:token@registry.invalid/ vp create @your-org:demo --no-interactive --directory app`

the error shows the registry with its userinfo masked

**Exit code:** 1

```
Failed to read @your-org/create manifest: Request cannot be constructed from a URL that includes credentials: https://***@registry.invalid/@your-org/create
```
