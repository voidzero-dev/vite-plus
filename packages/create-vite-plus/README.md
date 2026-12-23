# create-vite-plus

Create a new [Vite+](https://viteplus.dev) project without installing the global `vp` CLI.

```bash
pnpm create vite-plus
npm create vite-plus@latest
yarn create vite-plus
bun create vite-plus
```

This runs [`vp create`](https://viteplus.dev/guide/create) from the `vite-plus` package. The package manager that ran it also runs the template and installs the project, unless you pass `--package-manager` or create the project inside an existing workspace.

Outside an existing workspace, a package manager that the template declares in its `package.json` installs the project, even with `--package-manager`. Without the global `vp` CLI, it must be on your `PATH`. See [Package manager selection](https://viteplus.dev/guide/create#package-manager-selection).

Arguments are forwarded unchanged, so the first argument is the template:

```bash
pnpm create vite-plus vite:application --directory my-app
pnpm create vite-plus vite -- --template react-ts
```

npm needs `--` before options meant for `vp create`, for example `npm create vite-plus@latest -- vite:library --no-interactive`.
