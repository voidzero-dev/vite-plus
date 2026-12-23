# root_dev_script

The root dev script selects only web. The recursive command targets every package.

## `vpt json-edit package.json scripts.dev 'vp run web#dev'`


## `vpt json-edit apps/web/package.json scripts.dev 'echo web'`


## `vpt json-edit apps/admin/package.json scripts.dev 'echo admin'`


## `vp dev`

**Exit code:** 1

```
error: `vp dev` at the workspace root needs a target package.

  Packages in this workspace:
    admin             apps/admin
    web               apps/web
    ui                packages/ui
    app-root-listing  .

  Pass a directory:  vp -C apps/admin dev
  Or run the root dev script:  vpr dev
  Or run every package's dev script:  vp run -r dev
```

## `vpr dev`

The suggested command runs only web.

```
~/apps/web$ echo web ⊘ cache disabled
web
```

## `VP_RUN=1 vp dev`

**Exit code:** 1

```
error: `vp dev` at the workspace root needs a target package.

  Packages in this workspace:
    admin             apps/admin
    web               apps/web
    ui                packages/ui
    app-root-listing  .

  Pass a directory:  vp -C apps/admin dev
  Or run every package's dev script:  vp run -r dev
```

## `npm_lifecycle_event=dev vp dev`

**Exit code:** 1

```
error: `vp dev` at the workspace root needs a target package.

  Packages in this workspace:
    admin             apps/admin
    web               apps/web
    ui                packages/ui
    app-root-listing  .

  Pass a directory:  vp -C apps/admin dev
  Or run every package's dev script:  vp run -r dev
```

## `vpt json-edit package.json scripts.dev '  vp dev  '`


## `vp dev`

Running the root script would repeat the listing.

**Exit code:** 1

```
error: `vp dev` at the workspace root needs a target package.

  Packages in this workspace:
    admin             apps/admin
    web               apps/web
    ui                packages/ui
    app-root-listing  .

  Pass a directory:  vp -C apps/admin dev
  Or run every package's dev script:  vp run -r dev
```
