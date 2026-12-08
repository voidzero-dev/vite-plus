# create_org_registry_paths

Two registries on one host serve different archives for the same scope and version, so the second project must not reuse the first extraction.

## `npm_config_@your-org:registry=${npm_config_registry}/team-a/ vp create @your-org:demo --no-interactive --directory app-a`

scaffold from the team-a registry


## `vpt print-file app-a/src/index.ts`

the team-a template

```
export const registry = "team-a";
```

## `npm_config_@your-org:registry=${npm_config_registry}/team-b/ vp create @your-org:demo --no-interactive --directory app-b`

scaffold from the team-b registry on the same host


## `vpt print-file app-b/src/index.ts`

the team-b template, not the cached team-a extraction

```
export const registry = "team-b";
```
