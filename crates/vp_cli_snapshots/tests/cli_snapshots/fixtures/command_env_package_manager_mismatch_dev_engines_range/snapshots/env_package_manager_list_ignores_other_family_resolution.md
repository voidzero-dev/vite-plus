# env_package_manager_list_ignores_other_family_resolution

A concrete family selector must not resolve the project-selected manager from another family.

## `NPM_CONFIG_REGISTRY=http://127.0.0.1:9 vp env list yarn --json`

a package-manager selector does not resolve an excluded package-manager family

```
{
  "package_managers": {
    "yarn": []
  }
}
```
