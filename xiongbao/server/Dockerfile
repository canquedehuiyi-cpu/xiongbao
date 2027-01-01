# The API, the app it serves, and the routines worker, in one image.
#
# ONE IMAGE ON PURPOSE. There is no CORS anywhere in the server, so the app must reach `/api` on its
# own origin. Shipping them together means a deployment needs one service and no path rules, and the
# two halves cannot end up disagreeing about which host they are on.
#
# The worker rides along for a smaller version of the same reason: it is the server's own routine
# sweep (`server/src/routines/sweep.ts`) in a loop, importing the server's source rather than a copy
# of it, so a worker built from another commit would be sweeping with somebody else's rules. One
# image runs either process; the command decides which.
#
# Multi-stage so the build's dependencies do not ship. Non-root because nothing here needs to be.
#
# Distinct from the repository-root `Dockerfile`: that root image is the main GHCR all-in-one release
# artifact (built by `.github/workflows/release.yml`), bundling `server/dist/*.js` with s6-overlay,
# Chromium, the docs toolchain, and optional embedded PostgreSQL 16. This `server/Dockerfile` is the
# source-run API + SPA + worker image for Compose (`docker-compose.yml`) and Helm deployments with an
# external PostgreSQL instance and no embedded Chromium, s6, or database.

FROM oven/bun:1.4.3 AS deps

WORKDIR /app

# Manifests before sources, so a source change does not reinstall the world.
COPY package.json bun.lock ./
# `patchedDependencies` in package.json names these files, and `bun install` refuses to run without them.
COPY patches patches
# The shared tsconfig, which every package extends. Vite reads it while transforming and fails
# without it, in a stack trace that names esbuild rather than a missing file.
COPY tsconfig.base.json tsconfig.base.json
COPY bunfig.toml bunfig.toml
COPY app/package.json app/package.json
COPY server/package.json server/package.json
COPY worker/package.json worker/package.json
# The device runner's code is not needed to build the server, but its workspace is named in
# `bun.lock`, and `bun install --frozen-lockfile` refuses the whole install when a workspace in the
# lockfile has no manifest on disk. The manifest alone is enough.
COPY runner/package.json runner/package.json
COPY shared/package.json shared/package.json
COPY toolkit/package.json toolkit/package.json
RUN bun install --frozen-lockfile


FROM deps AS app-build

# `prebuild` generates the app's config, so the app is built through its own script rather than by
# calling vite directly, or the generated file is missing and the build fails on an import.
COPY app app
COPY scripts scripts
COPY shared shared
COPY toolkit toolkit
# The server's source too: `generate-app-config` reads the tenant package through
# `server/src/tenant-package`, so the app cannot be built without it.
COPY server server
COPY examples examples
RUN bun run --cwd app build


FROM oven/bun:1.4.3 AS runtime

# Not root. The API opens a socket and talks to Postgres; neither needs privileges, and a Chromium
# container is a separate image with its own reasons.
RUN groupadd --system --gid 1001 xiongbao \
  && useradd --system --uid 1001 --gid xiongbao xiongbao

WORKDIR /app

COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/package.json package.json
COPY --from=deps /app/bun.lock bun.lock
# The install is hoisted (bunfig.toml): every package, the `@xiongbao/*` workspace links included, sits in
# the root `node_modules` above, and no workspace has a `node_modules` of its own to copy.

COPY server server
COPY shared shared
# The egress rules and their matcher (`server/src/computer/policy-network.ts`), plus the screen input
# validator (`server/src/devices/screen.ts`), imported directly from `agent-computer/src` rather than
# copied into `server/`. `egress.ts` imports its header names from `wire-headers.ts` (since 0.2.11),
# while `request-validation.ts` has only a type-only import from `screencast-session.ts`.
# `server/tests/server-dockerfile-agent-computer.test.ts` scans all runtime imports across `server/src`,
# `server/scripts`, `worker/src`, `toolkit/src`, `shared`, and the copied `agent-computer/src` files.
COPY agent-computer/src/egress.ts agent-computer/src/egress.ts
COPY agent-computer/src/wire-headers.ts agent-computer/src/wire-headers.ts
COPY agent-computer/src/request-validation.ts agent-computer/src/request-validation.ts
COPY toolkit toolkit
COPY examples examples
# Its source and manifest, not its tests. Run it with `bun ../worker/src/index.ts` from the working
# directory below; it reaches the server's source by relative import, so it needs `server/` beside
# it, which is already here.
COPY worker/package.json worker/package.json
COPY worker/src worker/src

# The built app, served by the process below. `APP_DIST_DIR` is what turns that on, so an image
# without this layer is still a working API.
COPY --from=app-build /app/app/dist app/dist
ENV APP_DIST_DIR=/app/app/dist

USER xiongbao:xiongbao

# Public release identity is baked into the final image, independently of installation sidecars.
ARG XIONGBAO_BUILD_VERSION
ARG XIONGBAO_BUILD_COMMIT
ARG XIONGBAO_BUILD_DISTRIBUTION_ID
ARG XIONGBAO_BUILD_REPOSITORY
ARG XIONGBAO_BUILD_CHANNEL
ENV XIONGBAO_BUILD_VERSION=${XIONGBAO_BUILD_VERSION} \
    XIONGBAO_BUILD_COMMIT=${XIONGBAO_BUILD_COMMIT} \
    XIONGBAO_BUILD_DISTRIBUTION_ID=${XIONGBAO_BUILD_DISTRIBUTION_ID} \
    XIONGBAO_BUILD_REPOSITORY=${XIONGBAO_BUILD_REPOSITORY} \
    XIONGBAO_BUILD_CHANNEL=${XIONGBAO_BUILD_CHANNEL}

# Where this server runs, said by the image so no deployment has to. On a single-user XiongBao outside a
# container only callers on this machine are the administrator; in here every caller arrives through
# the container engine's network, so that rule would refuse everybody. See `singleUserAccess` in
# server/src/config.ts.
ENV XIONGBAO_IN_CONTAINER=true
ENV NODE_ENV=production
ENV PORT=3001
EXPOSE 3001

WORKDIR /app/server

# Migrations are a release step, not a start step: two replicas starting together would race, and a
# failed migration should stop a deploy rather than leave a half-migrated database serving.
CMD ["bun", "src/production-entry.ts"]
