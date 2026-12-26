# global_package_name_paths

Reject package names and metadata records that would resolve outside VP_HOME/packages, preserving files outside VP_HOME.

## `node verify.mjs`

```
Local packages with escaping names fail before creating files outside VP_HOME.
Metadata records naming another location are not listed or uninstalled.
```
