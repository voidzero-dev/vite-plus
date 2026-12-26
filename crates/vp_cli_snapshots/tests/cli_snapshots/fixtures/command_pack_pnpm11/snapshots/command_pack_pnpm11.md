# command_pack_pnpm11

## `vp pm pack`

should pack current package

```
package: command-pack-pnpm11@1.0.0
Tarball Contents
package.json
Tarball Details
command-pack-pnpm11-1.0.0.tgz
```

## `vpt rm -f command-pack-pnpm11-1.0.0.tgz`


## `vp pm pack --out ./dist/package.tgz`

should pack with output file

```
package: command-pack-pnpm11@1.0.0
Tarball Contents
package.json
Tarball Details
<workspace>/dist/package.tgz
```

## `vpt rm -rf ./dist`

```
```

## `vp pm pack --pack-destination ./dist`

should pack with destination

```
package: command-pack-pnpm11@1.0.0
Tarball Contents
package.json
Tarball Details
<workspace>/dist/command-pack-pnpm11-1.0.0.tgz
```

## `vpt rm -rf ./dist`

```
```

## `vp pm pack --json --pack-gzip-level 9`

should pack with gzip compression level

```
{
  "name": "command-pack-pnpm11",
  "version": "1.0.0",
  "filename": "command-pack-pnpm11-1.0.0.tgz",
  "files": [
    {
      "path": "package.json"
    }
  ]
}
```

## `vpt rm -f command-pack-pnpm11-1.0.0.tgz`


## `vp pm pack --json`

should pack with json output

```
{
  "name": "command-pack-pnpm11",
  "version": "1.0.0",
  "filename": "command-pack-pnpm11-1.0.0.tgz",
  "files": [
    {
      "path": "package.json"
    }
  ]
}
```

## `vpt rm -f command-pack-pnpm11-1.0.0.tgz`


## `vp pm pack -- --loglevel=warn`

should support pass through arguments

```
package: command-pack-pnpm11@1.0.0
Tarball Contents
package.json
Tarball Details
command-pack-pnpm11-1.0.0.tgz
```

## `vpt rm -f command-pack-pnpm11-1.0.0.tgz`

