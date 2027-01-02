# XiongBao, whole, in one container.
#
# WHAT THIS IS FOR. Everything a laptop runs, minus the database, in one image on one port. Deploy it
# anywhere that runs a container and you get what `scripts/start.sh` gives you locally: the app, the
# API, and a browser the Bots can drive.
#
# WHAT IS NOT HERE, AND WHY.
#
#   PostgreSQL. A container filesystem does not survive a redeploy and the audit trail is the
#   product. `DATABASE_URL` points at a managed instance, which is one click on every platform this
#   is meant to run on.
#
#   The supervisor. It exists to give each Bot its own container, which needs a Docker socket, which
#   no serverless container platform permits. Without it every Bot shares the browser below, exactly
#   as they do on a laptop with no supervisor configured. Per-Bot isolation is A6.
#
# Chromium comes from Playwright's own installer, but the final image is not Playwright's all-browser
# image. Keep this version matched to `agent-computer/package.json`: bump both or neither.

FROM node:24.18.1-bookworm-slim AS node-toolchain
FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS bun-toolchain

FROM ubuntu:24.04 AS base

# The Bun image digest pins the amd64/arm64 release bytes, including if its tag changes.
ARG PLAYWRIGHT_VERSION=1.62.1
# Keep Bun and global installs readable by the runtime's unprivileged user.
ENV BUN_INSTALL=/usr/local
ENV PATH="/usr/local/bin:${PATH}"
ENV DEBIAN_FRONTEND=noninteractive
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# Ubuntu's primary mirror can serve a package index that disagrees with its own release file for
# hours ("File has unexpected size ... Mirror sync in progress?"), and then every build here fails.
# The Azure mirror is public and kept in step, so apt reads from it unless UBUNTU_MIRROR says
# otherwise (arm64 reads ports.ubuntu.com, which this leaves alone). Retries cover a dropped download.
ARG UBUNTU_MIRROR=http://azure.archive.ubuntu.com/ubuntu
RUN sed -i "s#http://archive.ubuntu.com/ubuntu/\?#${UBUNTU_MIRROR}/#; s#http://security.ubuntu.com/ubuntu/\?#${UBUNTU_MIRROR}/#" /etc/apt/sources.list.d/ubuntu.sources \
  && printf 'Acquire::Retries "5";\n' > /etc/apt/apt.conf.d/80-retries
COPY --from=node-toolchain /usr/local /usr/local
COPY --from=bun-toolchain /usr/local/bin/bun /usr/local/bin/bun
# `--no-shell` and the bunx cache: see agent-computer/Dockerfile, which installs the same browser.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip xz-utils \
  && ln -s bun /usr/local/bin/bunx \
  && bunx --bun "playwright@${PLAYWRIGHT_VERSION}" install --with-deps --no-shell chromium \
  && rm -rf /root/.cache /root/.bun /usr/local/install/cache /tmp/* /var/lib/apt/lists/* \
  # PINNED, BECAUSE THE CHART NAMES THESE NUMBERS. `computers.podSecurityContext` runs a computer
  # pod as 1001, and without `--uid` that is only where these happen to land today: `ubuntu:24.04`
  # ships its own `ubuntu` user at 1000, so the next two are 1001 and 1002. Let the base add one
  # more user ahead of these and every number shifts, the chart keeps asking for 1001, and a Bot's
  # computer starts as a uid that owns none of its files. Pinning makes it a contract.
  && useradd --uid 1001 --create-home --shell /bin/bash pwuser \
  && useradd --uid 1002 --create-home --shell /usr/sbin/nologin apiuser


FROM base AS deps

WORKDIR /src

# Manifests first, so editing a source file does not reinstall the world.
COPY package.json bun.lock ./
# `patchedDependencies` in package.json names these files, and `bun install` refuses to run without them.
COPY patches patches
COPY tsconfig.base.json bunfig.toml ./
COPY app/package.json app/package.json
COPY server/package.json server/package.json
COPY worker/package.json worker/package.json
# The device runner is not IN this image, but its workspace is in `bun.lock`, and
# `bun install --frozen-lockfile` refuses the whole install when a workspace named by the lockfile
# has no manifest on disk. So the manifest is copied even though nothing from `runner/` is.
COPY runner/package.json runner/package.json
COPY shared/package.json shared/package.json
COPY toolkit/package.json toolkit/package.json
RUN bun install --frozen-lockfile

# The lockfile travels with the manifest, because `--frozen-lockfile` with no lockfile in the context
# is not an error: bun resolves afresh, succeeds, and the flag has decorated nothing. With both files
# here, the tree in the image is the tree this repository resolved and committed. Bun is already
# pinned twenty-odd lines above for the same reason; this is the install below it.
COPY agent-computer/package.json agent-computer/package.json
COPY agent-computer/bun.lock agent-computer/bun.lock
RUN cd agent-computer && bun install --frozen-lockfile

# A second tree with the build-time dependencies left out, for the runtime stage to take. Vite,
# biome and the test tooling are a gigabyte that nothing in a running container imports.
RUN mkdir -p /prod && cp package.json bun.lock bunfig.toml /prod/ && cp -R patches /prod/patches \
  && cd /prod && mkdir -p app server worker runner shared toolkit \
  && cp /src/app/package.json app/package.json \
  && cp /src/server/package.json server/package.json \
  && cp /src/worker/package.json worker/package.json \
  && cp /src/runner/package.json runner/package.json \
  && cp /src/shared/package.json shared/package.json \
  && cp /src/toolkit/package.json toolkit/package.json \
  && bun install --frozen-lockfile --production


# THE SERVER AS BUNDLED FILES. Each entry point becomes one file in /out/server/dist, with the npm
# packages left external (they resolve from /app/node_modules as before) and everything of ours inlined.
#
# DIST, NOT /app/server ITSELF. tenant-package.ts finds `examples/personal` with
# `new URL("../../examples/personal", import.meta.url)`; from `server/src/` that is /app/examples, and
# `server/dist/` is the same depth. One level up it would be /examples. For the same reason
# `scripts/migrate.ts` can say `join(import.meta.dir, "..")` and still find `server/drizzle`.
#
# `import.meta.main` is DEFINED true for the three scripts that guard their work with it. A shim
# imports the bundle, and an imported module is never `main`, so without this `bun scripts/migrate.ts`
# would load, do nothing and exit 0.
FROM deps AS server-bundle
COPY shared shared
COPY toolkit toolkit
# policy-network imports agent-computer/src/egress by relative path.
COPY agent-computer/src agent-computer/src
COPY server server
COPY scripts/composio-smoke.ts scripts/composio-smoke.ts
# `server/src/production-entry.ts` matches `server/Dockerfile` and `scripts/start.sh` so `eventsource`
# evaluates as ESM before `index.ts` loads.
RUN set -eu; mkdir -p /out/server/dist; \
    bundle() { \
      bun build "$1" --target=bun --minify --packages=external ${3:+--define import.meta.main=true} \
        --outfile "/out/server/dist/$2.js"; \
    }; \
    bundle server/src/production-entry.ts server; \
    bundle server/scripts/migrate.ts migrate main; \
    bundle server/scripts/fire-routines.ts fire-routines; \
    bundle server/scripts/cull-idle-computers.ts cull-idle-computers; \
    bundle server/scripts/cull-staged-attachments.ts cull-staged-attachments main; \
    bundle server/scripts/grant-admin.ts grant-admin; \
    bundle server/scripts/check-account-only.ts check-account-only; \
    bundle scripts/composio-smoke.ts composio-smoke

# The source half of the runtime tree, with what a running container never reads taken out. The
# runtime stage copies from here instead of from the build context, so the image carries the code that
# runs and not the checks on it. Each deletion below has its reason; the ones that stay stay because
# the server reads them at start (migrations, recovery, the tenant packages).
FROM ubuntu:24.04 AS runtime-src
COPY server /out/server
# The server as bundled files (stage server-bundle), and the one-line shims that keep every path an
# operator, a chart or a manual names pointing at them. See docker/server-shims.
COPY --from=server-bundle /out/server/dist /out/server/dist
COPY docker/server-shims /shims
COPY shared /out/shared
COPY toolkit /out/toolkit
COPY examples /out/examples
COPY agent-computer/src /out/agent-computer/src
COPY agent-computer/package.json /out/agent-computer/package.json
# The computer's ACP host (agent-computer/src/acp-cloud.ts) imports the runner's own host by relative path
# (`../../runner/src/acp/host`), and index.ts imports acp-cloud at start: without these files the computer
# dies on its first line. The same set agent-computer/Dockerfile copies (tests/acp-adapters-image.test.ts holds
# both). No adapter is installed in this image: a cloud employee's open only fails with start_failed here.
COPY runner/src/acp /out/runner/src/acp
COPY runner/src/idle.ts runner/src/mcp-client.ts runner/src/bundled-runtime.ts /out/runner/src/
RUN cd /out \
  # server/tests is the server's own test suite and server/tsconfig.tests.json only configures it;
  # nothing under src imports either. Most of the lines this image carried that do not belong to it.
  && find server/tests server/tsconfig.tests.json -delete \
  # The TypeScript source of the server and its scripts does not ship: server/dist carries the code
  # that runs. What stays at the old paths are the shims copied in below, one `import` line each, so
  # `bun scripts/migrate.ts` from /app/server (the Helm jobs, the compose file, the operator manual)
  # still means what it always did.
  && find server/src server/scripts -delete \
  && cp -R /shims/. /out/ \
  # server/docs is documentation for people who read the repository. The server serves none of it.
  && find server/docs -delete \
  # toolkit/tests is the toolkit's suite, and it is not a package export.
  && find toolkit/tests -delete \
  # Unit tests that sit beside the shared sources and the browser's: they import bun:test, which the
  # production install does not carry, so they could not run here even if something wanted them.
  && find shared agent-computer/src -type f -name '*.test.ts' -delete \
  # examples holds the tenant packages the server loads (each one has a brand.yaml) next to sample
  # bots written against other frameworks, with their own manifests and lockfiles. Those are
  # starting points for a reader of the repository; no deployment runs them.
  && find examples -mindepth 1 -maxdepth 1 -type d ! -exec test -f '{}/brand.yaml' ';' -exec rm -rf '{}' +


FROM deps AS app-build

# The SPA configuration is baked during prebuild, not read when the container starts.
ARG TENANT_PACKAGE_DIR=../examples/xiongbao
ENV TENANT_PACKAGE_DIR=${TENANT_PACKAGE_DIR}

COPY app app
COPY scripts scripts
COPY shared shared
COPY toolkit toolkit
# The server's source as well: the app's prebuild step reads the tenant package through
# `server/src/tenant-package`, so the app cannot be built without it.
COPY server server
COPY examples examples
RUN bun run --cwd app build


FROM base AS runtime

# s6 rather than supervisord. The deciding difference is that s6 brings the container down when a
# supervised process exits, which is what makes the platform restart it. supervisord stays alive and
# the container keeps reporting healthy while the API inside it is dead.
ARG S6_OVERLAY_VERSION=3.2.1.0
# `TARGETARCH` is filled in by the builder. s6 names its tarballs by uname, so amd64 and arm64 have
# to be translated. Hardcoding one of them builds fine on the other and then fails at start with an
# exec format error, which reads as a broken image rather than a wrong download.
ARG TARGETARCH
# A GITHUB 504 MUST NOT FAIL THE BUILD. This was `ADD <url>`, and BuildKit works out an ADD's cache key
# by requesting the URL on every build, cache or no cache, retrying only a 429 or a 503. When
# github.com's release downloads answered 504 the build died with "failed to load cache key: invalid
# response status 504" before any cache was read. A RUN's cache key is its own text, so once this
# layer is in the cache the download is not attempted at all. When it does run, curl retries the
# 5xx, and if github.com's download page stays down the same file comes through the REST API's
# release-asset endpoint, which is served separately. Either way the bytes are checked against the
# checksums s6 publishes with the release (`<name>.sha256`), so a bump changes the version, the
# three checksums and the three asset ids together.
#
# The retries are longer than the defaults: GitHub's release downloads answered 504 often enough that
# the image job broke several times in one day, and an outage there has lasted over a minute, so each
# source keeps retrying for up to five minutes before the next is tried.
ARG S6_OVERLAY_NOARCH_SHA256=42e038a9a00fc0fef70bf0bc42f625a9c14f8ecdfe77d4ad93281edf717e10c5
ARG S6_OVERLAY_X86_64_SHA256=8bcbc2cada58426f976b159dcc4e06cbb1454d5f39252b3bb0c778ccf71c9435
ARG S6_OVERLAY_AARCH64_SHA256=c8fd6b1f0380d399422fc986a1e6799f6a287e2cfa24813ad0b6a4fb4fa755cc
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) S6_ARCH=x86_64; S6_ARCH_SHA256="${S6_OVERLAY_X86_64_SHA256}"; S6_ARCH_ASSET=252547925 ;; \
      arm64) S6_ARCH=aarch64; S6_ARCH_SHA256="${S6_OVERLAY_AARCH64_SHA256}"; S6_ARCH_ASSET=252547981 ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    fetch() { \
      curl -fsSL --retry 30 --retry-all-errors --retry-delay 10 --retry-max-time 300 -o "/tmp/$1" \
        "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/$1" \
      || curl -fsSL --retry 30 --retry-all-errors --retry-delay 10 --retry-max-time 300 \
        -H 'Accept: application/octet-stream' -o "/tmp/$1" \
        "https://api.github.com/repos/just-containers/s6-overlay/releases/assets/$2"; \
      echo "$3  /tmp/$1" | sha256sum -c -; \
    }; \
    fetch s6-overlay-noarch.tar.xz 252547954 "${S6_OVERLAY_NOARCH_SHA256}"; \
    fetch "s6-overlay-${S6_ARCH}.tar.xz" "${S6_ARCH_ASSET}" "${S6_ARCH_SHA256}"; \
    tar -C / -Jxpf /tmp/s6-overlay-noarch.tar.xz; \
    tar -C / -Jxpf "/tmp/s6-overlay-${S6_ARCH}.tar.xz"; \
    rm /tmp/s6-overlay-*.tar.xz

# WHAT THE X SERVER EXPECTS TO FIND, made by root. A Bot's computer starts Xvfb as `pwuser` (s6 drops
# to it; a chart computer pod is 1001 from the start, `computers.podSecurityContext`). Xvfb wants
# /tmp/.X11-unix owned by root and sticky, will not make it as anyone else, and said
# `_XSERVTransmkdir: ERROR: euid != 0` at every start though the display worked. Made here with the
# mode it would have made, it is simply there. /tmp is the image's own in every pod the chart runs:
# no volume is mounted over it.
#
# The keysym names Ubuntu 24.04's keyboard data uses and its libX11 does not know yet, which xkbcomp
# warned about once each at every start. See the file.
RUN install -d -m 1777 /tmp/.X11-unix
COPY docker/x11/XKeysymDB /usr/share/X11/XKeysymDB

WORKDIR /app

# THE TREE COMES FROM /prod. The install is hoisted (bunfig.toml, copied into /prod above so the pruned
# install is laid out the same way): every package, the `@xiongbao/*` workspace links included, sits in
# the root `node_modules`, and no workspace has a `node_modules` of its own. Taking it from /prod rather
# than /src is what makes the prune count: `@copilotkit/aimock`, a development dependency, is absent
# rather than shipped.
COPY --from=deps /prod/node_modules node_modules
COPY --from=deps /src/package.json package.json
COPY --from=deps /src/bun.lock bun.lock
# The browser's tree is a separate install root with its own lockfile rather than a workspace of the
# one above, so there is no /prod half of it to take and it ships as resolved, `typescript` included.
# Pruning it would mean a second `--production` install in the stage above.
COPY --from=deps /src/agent-computer/node_modules agent-computer/node_modules

COPY --from=runtime-src /out/server server
COPY --from=runtime-src /out/shared shared
COPY --from=runtime-src /out/toolkit toolkit
COPY --from=runtime-src /out/examples examples
COPY --from=runtime-src /out/agent-computer/src agent-computer/src
COPY --from=runtime-src /out/agent-computer/package.json agent-computer/package.json
COPY --from=runtime-src /out/runner/src runner/src

# `bun run composio:smoke`, because the manifest copied above carries that entry and the question it
# answers belongs here rather than on a laptop: it asks what THIS deployment's Composio key can see,
# and that key is the one in this container's environment. It reads `server/src/plugins/composio*`,
# which is bundled into server/dist/composio-smoke.js now that the source does not ship, so
# scripts/composio-smoke.ts in the image is a one-line shim (docker/server-shims).
#
# ONE SHIM, NOT `scripts/`. The others there are the laptop's. `diagram` and `mock:knowledge` reach
# for `roughjs` and `@copilotkit/aimock`, which the prune above removes; `test:ci` runs a suite that
# is not in the image; `generate:app-config` writes a file the build has already baked into
# `app/dist`. Copying the directory ships four more entries with nothing to do here, to fix one that
# has something to do.
COPY --from=runtime-src /out/scripts scripts

# The built app, served by the API on the same origin. There is no CORS in this server, so this is
# not a convenience: two origins would simply fail.
COPY --from=app-build /src/app/dist app/dist

# MIT requires the copyright notice and license text to travel with the code. LICENSE is ours;
# THIRD-PARTY-NOTICES.md (which opens with the MIT notice of the code the product was first built from) is written by the app-build stage's prebuild (generate:app-config) from
# the full install, before the prune above removes anything.
COPY LICENSE /licenses/
COPY --from=app-build /src/THIRD-PARTY-NOTICES.md /licenses/THIRD-PARTY-NOTICES.md
ENV APP_DIST_DIR=/app/app/dist
ENV TENANT_PACKAGE_DIR=../examples/xiongbao

# The image's defaults (RLS_ENFORCE=refuse, SELF_HOST_BANNER=false, IN_CONTAINER=true) are not ENV. The
# env-defaults oneshot writes each under its XIONGBAO_ name only when the deployment does not set that
# name, so whatever a customer sets wins over the image.
COPY docker/defaults.env /etc/xiongbao/defaults.env

COPY docker/s6 /etc/s6-overlay

# Image flavor (Roadmap T-18):
#   full (default) — all-in-one image with embedded PostgreSQL 16 + pgvector, LibreOffice nogui, and Noto CJK.
#   standard       — slim single-container image for deployments with an external DATABASE_URL:
#                    omits embedded PostgreSQL (~380 MB), LibreOffice nogui (~1.2 GB), and Noto CJK (~300 MB)
#                    while keeping Chromium, Python docs libraries (docx/xlsx/pptx/weasyprint/reportlab/markitdown),
#                    pandoc, and WenQuanYi Micro Hei Chinese fonts.
ARG XIONGBAO_IMAGE_FLAVOR=full

# PostgreSQL, for the deployment that wants one thing to run rather than two.
#
# OFF UNLESS ASKED FOR. Set `EMBEDDED_POSTGRES=on` and the container runs its own; leave it and
# `DATABASE_URL` points wherever you like. The trade is the one you would expect: a database inside
# a container lives and dies with that container unless /var/lib/postgresql is a mounted volume, and
# the audit trail is the thing you would be losing.
RUN set -eu; \
  case "${XIONGBAO_IMAGE_FLAVOR}" in \
    full) \
      apt-get update && apt-get install -y --no-install-recommends \
        postgresql-16 postgresql-16-pgvector \
      && rm -rf /var/lib/apt/lists/* \
      && mkdir -p /var/lib/postgresql/data /var/run/postgresql \
      && chown -R postgres:postgres /var/lib/postgresql /var/run/postgresql ;; \
    standard) \
      echo "XIONGBAO_IMAGE_FLAVOR=standard: omitting embedded PostgreSQL (provide external DATABASE_URL)" ;; \
    *) \
      echo "Unsupported XIONGBAO_IMAGE_FLAVOR=${XIONGBAO_IMAGE_FLAVOR}; expected 'full' or 'standard'" >&2; exit 1 ;; \
  esac

# The default employee (pwuser) may install system packages as root, and nothing else as root.
#
# WHO THIS IS FOR. Only commands that run as pwuser: the default employee, with no employee header,
# and every Bot when COMPUTER_PER_BOT_USERS is off. With the switch on (the default below) each real
# employee runs as its own user and may not sudo at all (user decision, 2026-11-09). Bots are told
# to use the tools already here and to install new ones in their own workspace first (npm install
# without -g, bun add, a python3 venv), and not to try to escalate when sudo is refused; system
# packages a task commonly needs belong in this image (git, jq, python3 below).
#
# ONE COMMAND, NOT THE PACKAGE MANAGERS. This was `NOPASSWD: ALL`, then the package managers by name:
# apt-get, apt, dpkg, apt-key and apt-cache, with any arguments. The second read as a narrowing and
# was not one. `sudo apt-get update -o APT::Update::Pre-Invoke::=<command>` runs that command as
# root, and so do a `.deb` handed to dpkg and the pager `apt-get changelog` opens. Root here is not
# a Bot's own business: the supervisor is deliberately not in this image, so every Bot shares one
# computer, and `EMBEDDED_POSTGRES=on` is a documented way to run it. Root reads
# /run/s6/container_environment, which holds BETTER_AUTH_SECRET, KEY_ENCRYPTION_KEY and the
# database's password, and with those every credential, every session and the audit database.
#
# So of the package managers, sudo runs `xiongbao-apt` and nothing else (the only other sudo rule is
# the per-employee helper's `ensure` and `run`, below). It takes `update`, or `install` and package
# names, and refuses any other argument; `docker/xiongbao-apt` says what it refuses and why. Root's,
# in a directory that is root's, so the Bot cannot change what sudo runs. `sudo xiongbao-apt install
# jq` is what a model runs here, as pwuser. `sudo apt-get` is refused.
#
# Only this path exists and only this path is in sudoers (sudo matches a command by its path). A skill that names
# the helper under another path fails as "command not found" until it is re-run under this one.
#
# The environment stays sudo's to reset (`env_reset` in Ubuntu's /etc/sudoers) and the helper
# clears it again, so nothing the Bot exports reaches apt-get. DEBIAN_FRONTEND is set by the
# helper rather than passed through.
#
# WHAT THIS IS NOT. It is a floor, not a boundary. Root is one CVE away and a shared container is not
# an isolation story for code a model wrote: that needs a computer per Bot and a sandbox under it,
# which is why per-Bot computers and gVisor are not optional extras next to this feature.
#
# `--security-opt no-new-privileges` turns setuid off, sudo with it: installing stops, and so does
# the helper that runs each employee as its own user (below). So use it only with
# COMPUTER_PER_BOT_USERS=off and Bots that need not install anything. With the switch on (the
# default below) /health would report the per-employee computer not ready.
COPY docker/xiongbao-apt /usr/local/sbin/xiongbao-apt
RUN apt-get update && apt-get install -y --no-install-recommends sudo \
  && rm -rf /var/lib/apt/lists/* \
  && chown root:root /usr/local/sbin /usr/local/sbin/xiongbao-apt \
  && chmod 0755 /usr/local/sbin /usr/local/sbin/xiongbao-apt \
  && printf '%s\n' \
    'pwuser ALL=(root) NOPASSWD: /usr/local/sbin/xiongbao-apt' \
    > /etc/sudoers.d/pwuser \
  && chmod 0440 /etc/sudoers.d/pwuser \
  && visudo -cf /etc/sudoers.d/pwuser

# EACH EMPLOYEE ITS OWN LINUX USER. An employee's commands run as `xb-<botKey>` (a uid in
# 20000-59999), in `/workspace/bots/<botKey>`, through the narrow root helper `xb-bot`: pwuser may
# sudo its `ensure`, `run` and `shell` (the employee's live terminal, as the employee) and nothing
# else of it. `restore`, which s6 runs as root at start
# (`computer-users`), is not in sudoers. Each employee has a primary group of its own (gid = uid
# where free, hence the SYS_GID range) and `xbbots` beside it; pwuser is alone in `xbcomp`, the group
# of every employee directory, so the file tools reach them all.
#
# EMPLOYEES DO NOT SUDO. Not even `xiongbao-apt`, which pwuser keeps above: no sudoers file names an
# employee user. Root reads every other employee's directory, the browser profiles and the container's
# environment. An employee installs user-level tools in its own directory (npm install, bun add,
# `python3 -m venv .venv` then `.venv/bin/pip install`); system packages it needs belong in this
# image, hence git, jq, python3, python3-venv and ripgrep here (ripgrep for `computer_grep`, which
# falls back to plain grep without it).
#
# `acl` for the default ACLs that let the file tools and the employee's commands write each other's
# files; `procps` for `ps`/`pgrep`.
COPY docker/xb-bot.sh /usr/local/sbin/xb-bot
RUN apt-get update && apt-get install -y --no-install-recommends acl procps git jq python3 python3-venv ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && chown root:root /usr/local/sbin/xb-bot \
  && chmod 0755 /usr/local/sbin/xb-bot \
  && groupadd xbcomp \
  && groupadd xbbots \
  && usermod -aG xbcomp pwuser \
  && sed -i -E '/^#?[[:space:]]*SYS_[UG]ID_(MIN|MAX)[[:space:]]/d' /etc/login.defs \
  && printf '%s\n' 'SYS_UID_MIN 20000' 'SYS_UID_MAX 59999' 'SYS_GID_MIN 20000' 'SYS_GID_MAX 59999' >> /etc/login.defs \
  && printf '%s\n' \
    'pwuser ALL=(root) NOPASSWD: /usr/local/sbin/xb-bot ensure *, /usr/local/sbin/xb-bot run *, /usr/local/sbin/xb-bot shell *' \
    > /etc/sudoers.d/xb-bot \
  && chmod 0440 /etc/sudoers.d/xb-bot \
  && visudo -cf /etc/sudoers.d/xb-bot
ENV COMPUTER_PER_BOT_USERS=on

# 生成与读取文档的环境，与 agent-computer/Dockerfile 同一套（docker/docs-toolchain）：Python 文档库与
# markitdown、pandoc、中文字体（full 版附带 Noto CJK + 文泉驿微米黑及 LibreOffice 无界面精简版；
# standard 版保留文泉驿微米黑、pandoc 与全部 Python 文档库，省略约 1.5 GB 的 LibreOffice 与 Noto CJK）。
# 装完当场生成一遍各类文件再读回来，出不了中文就构建失败；CI 的 image job 再以员工用户跑一次同一个自检。
COPY docker/docs-toolchain /opt/docs-toolchain
RUN set -eu; \
  case "${XIONGBAO_IMAGE_FLAVOR}" in \
    full) \
      apt-get update && apt-get install -y --no-install-recommends \
        python3 python3-venv fontconfig fonts-noto-cjk fonts-wqy-microhei pandoc \
        libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0 \
        libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
      && rm -rf /var/lib/apt/lists/* \
      && sh /opt/docs-toolchain/install.sh /opt/docs-toolchain/requirements.txt \
      && python3 /opt/docs-toolchain/selfcheck.py --require-pandoc --require-soffice \
      && rm -rf /root/.cache /tmp/* ;; \
    standard) \
      apt-get update && apt-get install -y --no-install-recommends \
        python3 python3-venv fontconfig fonts-wqy-microhei pandoc \
        libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0 \
      && rm -rf /var/lib/apt/lists/* \
      && sh /opt/docs-toolchain/install.sh /opt/docs-toolchain/requirements.txt \
      && python3 /opt/docs-toolchain/selfcheck.py --require-pandoc \
      && rm -rf /root/.cache /tmp/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* ;; \
    *) \
      echo "Unsupported XIONGBAO_IMAGE_FLAVOR=${XIONGBAO_IMAGE_FLAVOR}; expected 'full' or 'standard'" >&2; exit 1 ;; \
  esac

# THE PACKAGE MANAGER AND THE SHELL STAY. Both were removed here once as hardening, which was
# backwards: a Bot being able to open a shell and use the tools it needs is a requested feature, not
# an oversight. Removing them hardens the image by deleting the product. What an employee may not
# do is become root to install one: it installs user-level tools in its own workspace instead.
#
# What makes that safe is not their absence. It is that a Bot reaches them the same way it reaches
# anything else, through the gateway: resolve, decide against the policy, write the audit row, then
# act. A command is a decision like a click is.

# Where a Bot's files live. Mount a volume here to keep them across a redeploy; without one they are
# as durable as the container, which for a trial is the honest default.
ENV WORKSPACE_DIR=/workspace
ENV PROFILES_DIR=/profiles

# The browser is on loopback inside this container and reachable from nowhere else.
#
# No private-host allowance is set for it, and none is needed. Reaching the sibling process goes
# through `checkComputerAddress`, which decides on the protocol and the metadata floor and never
# consults `AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS`. That switch governs where a *Bot* may browse and
# which endpoint one may be registered against, so setting it here bought nothing for this address
# and let a Bot reach whatever this container's network reaches, which on a default bridge is the
# host's LAN.
ENV AGENT_COMPUTER_URL=http://127.0.0.1:4100

# NOTHING THAT MATTERS RUNS AS ROOT.
#
# s6 stays root because that is the only way it can drop each service to a different user, and they
# genuinely differ: the browser and the Bot's shell run as `pwuser`, the API and migrations as
# `apiuser`, the database as `postgres`. One shared account would put the process that renders the
# open internet in the same skin as the one holding the audit trail.
#
# This matters more than usual here. Chromium is launched with `--no-sandbox` unless the host can
# support its sandbox, and with that flag the process user IS the boundary, so root would mean a
# page exploit lands as root.
#
# The two directories the browser writes are its workspace and its profile, the second being what
# keeps a Bot signed in between turns. Owned here, because a non-root process cannot create them at
# the root of the filesystem and the failure surfaces as EACCES on the first navigation. Its other
# writes go to its home directory and /tmp, which it can write already.
#
# /APP STAYS ROOT'S. It was chowned to `pwuser` along with these two when the API ran as `pwuser`
# too, and stayed that way after the API moved to `apiuser`. Owning it let a Bot's shell rewrite
# the code the API runs on its next start, and `app/dist`, which the API serves from disk on every
# request: a script added to `index.html` runs in the browser of every admin who opens the app.
# Nothing either process runs writes under /app, so both read it and neither owns it.
#
# Root's is not yet read-only to everybody else. Bun's install leaves each package's executable
# (`semver/bin/semver.js`, `typescript/bin/tsc`, fifty-odd of them) at mode 0777, so a Bot could
# still rewrite those. Taking the write bit for group and others off is what makes "root's" true.
RUN mkdir -p /workspace /profiles \
  && chown -R pwuser:pwuser /workspace /profiles \
  && find /app -perm /022 ! -type l -exec chmod go-w {} +

# Where the embedded database answers, when there is one. Overridden by whatever you set, so an
# external database needs no special case: set DATABASE_URL and EMBEDDED_POSTGRES stays off.
ENV EMBEDDED_POSTGRES=off
# Embedded startup generates app/owner URLs. External deployments must provide
# an app URL explicitly; no owner URL is a safe fallback for the API. The readiness gate refuses
# that start: RLS_ENFORCE=refuse, from docker/defaults.env (above).
ENV S6_BEHAVIOUR_IF_STAGE2_FAILS=2

# Public, build-bound identity. A build that passes no --build-arg leaves it unknown (the root release
# workflow passes none today, so its images report the same unknown identity they always did).
#
# NOT ENV: A LINE OF THE DEFAULTS FILE, AND ONLY WHEN SET. An unset argument still becomes an EMPTY
# variable, and baked into ENV it would stand in for, or be copied over, the
# identity a deployment supplies at run time. So each argument that is set becomes `BUILD_<X>=<value>`
# in /etc/xiongbao/defaults.env, which the env-defaults oneshot writes under its XIONGBAO_ name only when
# the deployment does not set the identity itself; an unset one writes nothing. A value is one line:
# one holding a line break could add a key of its own to the file, so it fails the build instead.
# The image's last RUN, so a new commit's arguments rebuild this layer and nothing before it.
#
# release.yml already labels its images with org.opencontainers.image.version and .revision, which is
# what `docker inspect` shows of the identity; no second label is set here.
ARG XIONGBAO_BUILD_VERSION
ARG XIONGBAO_BUILD_COMMIT
ARG XIONGBAO_BUILD_DISTRIBUTION_ID
ARG XIONGBAO_BUILD_REPOSITORY
ARG XIONGBAO_BUILD_CHANNEL
RUN set -eu; \
    add() { \
      [ -n "$2" ] || return 0; \
      if [ "$(printf '%s' "$2" | wc -l)" -ne 0 ]; then \
        echo "XIONGBAO_BUILD_$1 holds a line break; a build identity is one line" >&2; exit 1; \
      fi; \
      printf 'BUILD_%s=%s\n' "$1" "$2" >> /etc/xiongbao/defaults.env; \
    }; \
    add VERSION "${XIONGBAO_BUILD_VERSION:-}"; \
    add COMMIT "${XIONGBAO_BUILD_COMMIT:-}"; \
    add DISTRIBUTION_ID "${XIONGBAO_BUILD_DISTRIBUTION_ID:-}"; \
    add REPOSITORY "${XIONGBAO_BUILD_REPOSITORY:-}"; \
    add CHANNEL "${XIONGBAO_BUILD_CHANNEL:-}"

# The usage-reporting switch of the agent runtime library is not an ENV here: it is in docker/defaults.env,
# which the env-defaults step reads and writes under its own name, only when the deployment has not set it.
# So it reaches the s6 services (the server among them, which also silences it itself), not a process
# started by hand with `docker exec`.

# Where this server runs, said by the image so no deployment has to. On a single-user XiongBao outside a
# container only callers on this machine are the administrator; in here every caller arrives through
# the container engine's network, so that rule would refuse everybody. See `singleUserAccess` in
# server/src/config.ts. It is IN_CONTAINER=true in docker/defaults.env (above).
ENV NODE_ENV=production
ENV PORT=3001
# The second port is the content origin (XIONGBAO_CONTENT_PORT=3773), where the pages an employee made
# are served apart from the app. Listening only when that variable is set; publishing it is the deployment's.
EXPOSE 3001
EXPOSE 3773

# One port out. The browser's 4100 is deliberately not exposed: it holds real logins and its only
# caller is the process next to it.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:3001/health'); process.exit(r.ok ? 0 : 1)"

ENTRYPOINT ["/init"]
