# command_env_node_index_cache

Node.js range resolution uses a single installed match offline and reads the version index only from the current mirror.

## `node verify.cjs`

```
vp lint, node -v and vp env current reuse the only installed match offline.
After a mirror switch, the new mirror's index selects the LTS install.
A 304 with max-age=0 revalidates the index on the next lookup.
A warm shim reuses its range selection while the preferred install stays the same.
The Node.js shim follows installs and removals in the same project.
```
