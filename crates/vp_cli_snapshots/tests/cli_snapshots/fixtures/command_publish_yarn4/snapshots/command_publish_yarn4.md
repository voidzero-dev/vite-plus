# command_publish_yarn4

## `vp install`


## `vp pm publish --dry-run`

should preview using native yarn npm publish without publishing

```
➤ YN0000: package.json
➤ YN0000: [DRY RUN] Package would be published to http://127.0.0.1:<port> with tag latest
➤ YN0000: Done in <duration>
```

## `vp pm publish --dry-run --json`

should preserve supported native JSON output without publishing

```
{"file":"package.json"}
{"name":"command-publish-yarn4","version":"1.0.0","registry":"http://127.0.0.1:<port>","tag":"latest","files":["package.json"],"access":null,"dryRun":true,"published":false,"message":"[DRY RUN] Package would be published to http://127.0.0.1:<port> with tag latest","provenance":false}
```

## `vp pm publish --force -- --help`

should reject force rather than translate it to tolerate-republish

**Exit code:** 1

```
yarn does not support --force.
```

## `vp pm publish pkg.tgz`

should reject an explicit target rather than use npm

**Exit code:** 1

```
yarn >= 2 does not support TARBALL|FOLDER.
```

## `vp pm publish --recursive`

should reject workspace publishing rather than use npm

**Exit code:** 1

```
yarn does not support --recursive.
```

## `vp pm publish --filter app`

should reject workspace selection rather than use npm

**Exit code:** 1

```
yarn does not support --filter.
```
