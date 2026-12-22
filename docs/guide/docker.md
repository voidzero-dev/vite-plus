# Docker

Vite+ publishes an official Docker image with the `vp` CLI preinstalled:

```bash
ghcr.io/voidzero-dev/vite-plus
```

Use it for builds, CI, and devcontainers. It is not intended as a production runtime image.

`vp` resolves the Node.js version from your project (`.node-version`, `devEngines.runtime`, or `engines.node`) and downloads that exact version during install/build. This means the image does not need Node-version-specific tags.

For production, use a multi-stage build: build the app with the Vite+ image, then copy only the resolved Node.js binary, build output, and production dependencies into a smaller runtime image.

## Image tags

Tags track the `vp` version:

| Tag                                                      | Meaning        |
| -------------------------------------------------------- | -------------- |
| `ghcr.io/voidzero-dev/vite-plus:latest`                  | Latest release |
| `ghcr.io/voidzero-dev/vite-plus:<major>`                 | Latest major   |
| `ghcr.io/voidzero-dev/vite-plus:<major>.<minor>`         | Latest minor   |
| `ghcr.io/voidzero-dev/vite-plus:<major>.<minor>.<patch>` | Exact version  |

The examples use `:latest` to track the newest release; pin an exact tag or a digest if you need reproducible builds. The image is published for `linux/amd64` and `linux/arm64` and runs as the non-root `vp` user by default. That user has passwordless `sudo`, so build/CI steps that need root (extra apt packages, `playwright install --with-deps`) work without changing the image user.

Browse all published versions and digests on the [GitHub package page](https://github.com/voidzero-dev/vite-plus/pkgs/container/vite-plus).

## Production: SSR / Node.js server app

For apps that run Node.js in production (SvelteKit, Nuxt, a custom Vite SSR server, and so on), build with the toolchain image and copy the resolved Node.js and the built app into a slim runtime stage:

```dockerfile [Dockerfile]
# syntax=docker/dockerfile:1

# --- build stage: the official Vite+ toolchain image ---
FROM ghcr.io/voidzero-dev/vite-plus:latest AS build
WORKDIR /app

# Install dependencies first so this layer is cached across source changes.
COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version* ./
RUN vp install --frozen-lockfile

# Build. vp reads .node-version and provisions that exact Node.js automatically.
COPY --chown=vp:vp . .
RUN vp build

# Export the exact resolved Node.js binary for the runtime stage.
RUN cp "$(vp env which node | head -1)" /tmp/node

# --- deps stage: production-only dependencies ---
# A separate, fresh `--prod` install so devDependencies (including the vite-plus
# toolchain) are excluded. Running `--prod` over the full install above would not
# prune the already-installed devDependencies.
FROM ghcr.io/voidzero-dev/vite-plus:latest AS deps
WORKDIR /app
COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version* ./
RUN vp install --frozen-lockfile --prod

# --- runtime stage: small, glibc, no vp ---
FROM debian:bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Official Node.js Linux builds started loading libatomic.so.1 in 25.0.0
# (nodejs/node#60790), and Debian slim images do not include it. The step is
# harmless for Node.js 24 and older.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 \
  && rm -rf /var/lib/apt/lists/*

# The exact Node.js from .node-version (official, signature-verified build).
COPY --from=build /tmp/node /usr/local/bin/node
# Fail the build if this image cannot start Node.js (a missing shared library).
RUN node --version

COPY --from=build /app/dist ./dist
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./

USER nobody
EXPOSE 3000
CMD ["node", "dist/server.js"]
```

The deployed image contains only Node.js plus your app and production dependencies, and matches `.node-version` exactly. It is much smaller than the default `node:*` image; see the distroless tip below for the smallest result.

::: warning Prune production dependencies in a separate stage
Install production dependencies in their own `deps` stage as shown. Running `vp install --prod` after a full `vp install` in the same stage does not remove the already-installed devDependencies, so the `vite-plus` toolchain would be copied into the runtime image. If your server bundle is fully self-contained (no un-bundled runtime dependencies), you can skip copying `node_modules` entirely.
:::

::: tip Smaller still
For a shell-less, minimal-CVE runtime, use distroless (`gcr.io/distroless/cc-debian13`) as the runtime base. It is glibc based, so the copied Node.js binary remains compatible. It has no shell and no package manager, so the `apt-get` step cannot run there. Replace the top of the runtime stage, from its `FROM` line through the `node --version` check, with the lines below, and keep the rest of the stage:

```dockerfile [Dockerfile]
FROM gcr.io/distroless/cc-debian13 AS runtime
WORKDIR /app
ENV NODE_ENV=production

# distroless has no apt-get, so take libatomic.so.1 from the build stage.
# The wildcard matches the x86_64 or aarch64 library directory.
COPY --from=build /usr/lib/*-linux-gnu/libatomic.so.1 /usr/lib/

# The exact Node.js from .node-version (official, signature-verified build).
COPY --from=build /tmp/node /usr/local/bin/node
# Exec form, because the image has no shell.
RUN ["/usr/local/bin/node", "--version"]
```

The toolchain image includes `libatomic.so.1`, so the build stage can supply it. `CMD` already uses exec form, which a shell-less image requires.

:::

::: tip Env files with a schema
When the project has a [`.env.schema`](/guide/dotenv#server-side-rendering), start the server through varlock, which checks the variables of the container. Add the schema and its types to the runtime stage, and change the command:

```dockerfile [Dockerfile]
# Copy the types file that `@generateTsTypes` in .env.schema names. varlock writes
# a file that is missing or out of date, so `nobody` must be its owner.
COPY --from=build --chown=nobody /app/.env.schema /app/env.d.ts ./
CMD ["node", "node_modules/varlock/bin/cli.js", "run", "--", "node", "dist/server.js"]
```

The build stage does not have the secrets of the server. Mark them `@dynamic=boot` in the schema, and `vp build` accepts that they are missing. List the env files that Git ignores in `.dockerignore` too, so that the values of your machine do not reach the build stage: `.env*.local`, and in a project from `vp create` also `.env`, `.env.*`, and `!.env.schema`. The build stage needs `.env.schema`: without it, `vp build` validates nothing. Set [`dotenv.schema: true`](/config/dotenv#schema) in `vite.config.ts` to make such a build fail.
:::

## Production: static SPA / SSG

A static site needs no Node.js at runtime; serve the build output with any static server:

```dockerfile [Dockerfile]
FROM ghcr.io/voidzero-dev/vite-plus:latest AS build
WORKDIR /app
COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version* ./
RUN vp install --frozen-lockfile
COPY --chown=vp:vp . .
RUN vp build

FROM nginx:alpine AS runtime
COPY --from=build /app/dist /usr/share/nginx/html
```

## Continuous integration

Use the image directly in container-based CI (GitLab CI, Buildkite, CircleCI, Jenkins, and others):

```yaml [.gitlab-ci.yml]
build:
  image: ghcr.io/voidzero-dev/vite-plus:latest
  script:
    - vp install --frozen-lockfile
    - vp check
    - vp test
    - vp build
```

On GitHub Actions, prefer [`setup-vp`](./ci) instead of the image.

## Browser mode tests (Vitest / Playwright)

Running as the non-root `vp` user is what you want for browsers: Chromium keeps its sandbox (running a browser as root disables it). Install the browser and its system libraries in the job. `playwright install --with-deps` needs root to `apt-get install` those libraries. The `vp` user has passwordless `sudo`, so Playwright uses it to install them without changing the image user:

```yaml [.gitlab-ci.yml]
test:
  image: ghcr.io/voidzero-dev/vite-plus:latest
  script:
    - vp install --frozen-lockfile
    - vp exec playwright install --with-deps chromium
    - vp test
```

`vp exec` runs the project's own Playwright (from your lockfile), so it installs the browser revision your tests expect. Prefer it over `vpx playwright install`, which would download whatever Playwright is latest and can fetch a different browser revision.

To bake the browser and its libraries into a derived image instead of installing them on every run, install the project dependencies first so the baked browser matches your lockfile, then install with the project's Playwright (root is available through `sudo`):

```dockerfile [Dockerfile]
FROM ghcr.io/voidzero-dev/vite-plus:latest
WORKDIR /app
COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version* ./
RUN vp install --frozen-lockfile
RUN vp exec playwright install --with-deps chromium
```

If Chromium crashes under load in CI, give the container more shared memory with `--ipc=host`; see the [Playwright Docker docs](https://playwright.dev/docs/docker).

## Devcontainers

Use the image as a ready-to-go development container with the toolchain preinstalled:

```jsonc [.devcontainer/devcontainer.json]
{
  "image": "ghcr.io/voidzero-dev/vite-plus:latest",
}
```

## Ad-hoc usage

Run any `vp` command against a project without installing vp on your machine:

```bash
docker run --rm -it -v "$PWD:/app" -w /app ghcr.io/voidzero-dev/vite-plus vp build
```

## Notes

- **Node.js version**: provisioned from `.node-version`, `engines.node`, or `devEngines.runtime` at build time, so there is no Node.js-specific image tag. The dependency `COPY` uses a `.node-version*` glob so the file is optional: projects that pin via `engines.node`/`devEngines.runtime` need no `.node-version`, and those that use one have it available in every stage.
- **Non-root user**: the image runs as the non-root `vp` user, so copy sources with `COPY --chown=vp:vp ...` as shown. Without it, `COPY` writes root-owned files that `vp install` cannot update (permission denied). The `vp` user has passwordless `sudo` for the occasional root step (installing extra apt packages or `playwright install --with-deps`), so you rarely need to switch the image user. The production runtime stage is a separate, vp-free base image, so this convenience does not reach your deployed image.
- **Native addons**: the image includes a C/C++ build toolchain (`build-essential`, `python3`), so native dependencies such as `better-sqlite3` compile during `vp install`.
- **glibc**: the image is glibc based so it uses the official, signature-verified Node.js builds.
- **libatomic**: official Node.js Linux builds started loading `libatomic.so.1` in Node.js 25.0.0 ([BUILDING.md](https://github.com/nodejs/node/blob/v26.14.0/BUILDING.md#official-binary-platforms-and-toolchains), [nodejs/node#60790](https://github.com/nodejs/node/issues/60790)). On a base image without it, `node` exits with `error while loading shared libraries: libatomic.so.1`. The toolchain image includes the library, and the runtime stage installs it. Node.js 24 and older do not load it. To check whether your Node.js version needs the step, remove it: the `node --version` check fails the build when the library is missing.
- **CA certificates**: on a base image without the `ca-certificates` package, such as `debian:bookworm-slim`, `vp` verifies HTTPS with the Mozilla root certificates that are built into it. See [TLS and CA Certificates](/guide/tls#images-without-ca-certificates).
- **Custom base image**: to add `vp` to your own base image instead, run the installer: `curl -fsSL https://vite.plus | bash` (set `VP_VERSION` to pin a version). If the base image has no `libatomic`, install it too (`libatomic1` on Debian and Ubuntu, `libatomic` on Fedora and RHEL): the installer completes without it, but Node.js 25 and later cannot start.
