# command_env_node_index_cache

Node.js range resolution uses a single installed match offline and reads the version index only from the current mirror.

## `node verify.cjs`

```
A single installed match resolves without the release index.
After a mirror switch, the new mirror's index selects the LTS install.
```
