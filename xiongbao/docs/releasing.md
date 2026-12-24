# Releasing

A release is a tag on a commit that is already on `main`. Pushing the tag starts
`.github/workflows/release.yml`, which does everything else. The workflow never creates or moves a
tag, and no image is built on somebody's laptop.

## Cutting one

1. Before cutting, [rebuild the changelog from the code](#rebuild-the-changelog-from-the-code).
2. In an ordinary pull request into `main`, set `version` in `package.json` to `X.Y.Z`, turn
   `## Unreleased` in [CHANGELOG.md](../CHANGELOG.md) into `## X.Y.Z`, and set `appVersion` in
   `charts/xiongbao/Chart.yaml` to the same version (the chart's default image tag is `v` plus
   `appVersion`). The changelog section is the release notes. Nothing is generated from commit
   subjects, because a commit subject is written for the person reading the diff and these notes are
   for the person deciding whether to upgrade.
3. Merge it once CI is green.
4. Push the tag `vX.Y.Z` to that merge commit on `main`.

To try the build first, run **熊宝发布** (`release.yml`) from the Actions tab on the tag with
`dry_run` checked: it builds the image and runs Gate 1 on it, and pushes, tags and publishes
nothing.

### Rebuild the changelog from the code

Entries added to `## Unreleased` since the last release are claims, not evidence, so none is
trusted as written. Before cutting a release, go through every change since the last release tag
(`git log vX.Y.Z..origin/main` and each one's diff), check it in the code, and write `## Unreleased`
from what the code shows: keep an entry only where the code proves it, rewrite one that overstates,
understates or misdescribes the change, drop one the code does not do, and add one for any change no
entry mentions. Land it on `main` as a pull request like any other.

## Release candidates

A candidate is a tag `vX.Y.Z-rc.N` (N from 1, no leading zeros) on a commit on `main`, with
`package.json` already at `X.Y.Z` and a non-empty `## X.Y.Z` section in the changelog. It is
published as a GitHub prerelease, so it is never Latest, and its image is tagged with the version
and `sha-<commit>`, never `latest`. When it holds up, tag the same version without the suffix.

## What the tag does

`release.yml` runs on a pushed `v*.*.*` or `v*.*.*-rc.*` tag, or by hand for an existing tag. Its
jobs, in order:

- `tag-check`: the tag is `vX.Y.Z` or `vX.Y.Z-rc.N`, it names the commit being built, `package.json`
  is at `X.Y.Z`, `CHANGELOG.md` has a non-empty `## X.Y.Z` section (it becomes the release notes),
  and the commit is on `origin/main` (`scripts/ci/release-tag.mjs`)
- `checks`: the whole of `ci.yml` on the tagged commit, less its own image build. Nothing is built
  unless it passes
- `image`: one `linux/amd64` image is built from `xiongbao/` and pushed to
  `ghcr.io/<owner>/<repository>` by digest only, with SBOM and a build provenance attestation. A
  re-run for the same commit reuses the digest already built, once its provenance shows
  `release.yml` built it from that commit
- `verify-digest`: that digest is pulled and Gate 1 runs on exactly it
- `promote`: only then does the digest get its tags: the version, `sha-<commit>`, and `latest` for a
  release that is not a candidate. A version or `sha-` tag that already names another digest is
  never moved
- `mirror`: when the `release` Environment sets `XB_REGISTRY`, the image is copied to our own
  registry (see below); otherwise this job is skipped
- `github-release`: writes `container-images.json` (the version, the commit, the GHCR image as
  `ghcr`, and under `images.xiongbao` our registry's copy or, without one, the GHCR image), uploads
  it with the delivery samples to our download page when one is configured, and publishes the
  GitHub Release with the changelog section as its notes and `container-images.json` as its asset.
  A candidate is marked as a prerelease. A Release that already exists for the same tag and commit
  only gets `container-images.json` uploaded again
- `g7-linux`: Gate 7 (`clean-deploy.yml`) installs the release the way a customer does, from the
  public GHCR image, with the embedded database and with a separate one. It fails until the GHCR
  package has been made public, which a person does once

## Our own registry: JD Cloud JCR

A release can copy its verified linux/amd64 image manifest to our own registry. The index around it,
with its provenance and SBOM attestations, stays on GHCR. Nothing happens until `XB_REGISTRY` is set
in the `release` Environment; then the `mirror` job in `release.yml` signs in and copies. This is for
servers in China, which pull from GHCR at about 24 KB/s.

JD Cloud's registry tokens last at most 24 hours, so no fixed password is stored. The job exchanges
an AccessKey for a six-hour token (copying a 1 GB image across the border can take over an hour) (`GetAuthorizationToken` of the `jdcloud_sdk` Python package) and
reads the user and password from the `docker login` command the API returns. The SDK is a source
archive checked against a hash written in `release.yml` and used without being built, and what it
imports is installed as hash-pinned wheels; both are installed in a shell with an empty environment,
so the installers are not handed any key (a same-user process could still read the parent's environment; the installers run no downloaded code). The token is not revoked after the job; it expires on its
own after six hours. Only the password is masked in logs: the user name is not a secret.

One-time setup:

1. In the JD Cloud console, create a registry (here `xiongbao-work`, region cn-north-1, URI
   `xiongbao-work-cn-north-1.jcr.service.jdcloud.com`) and a repository in it.
2. Create a sub-account whose policy allows only that registry's JCR actions: getting an
   authorization token, and pushing and pulling images. Create an AccessKey for it. Check the exact
   action names against the console's policy editor; they were not verified when this was written.
3. In the `release` Environment (Settings, Environments), set:

| Kind | Name | Value |
| --- | --- | --- |
| variable | `XB_REGISTRY` | the registry URI, no scheme and no path |
| variable | `XB_IMAGE_REPOSITORY` | the repository name, lowercase |
| variable | `XB_JDCLOUD_REGION` | `cn-north-1` |
| variable | `XB_JDCLOUD_REGISTRY_NAME` | `xiongbao-work` |
| secret | `XB_JDCLOUD_ACCESS_KEY_ID` | the sub-account's AccessKey ID |
| secret | `XB_JDCLOUD_SECRET_ACCESS_KEY` | its secret |

Set either these four JD Cloud settings or the fixed `XB_REGISTRY_USERNAME` and
`XB_REGISTRY_PASSWORD` secrets (for another registry), never both and never half of one: the
sign-in step stops with an error.

Two more things to set up on the GitHub side:

- The `release` Environment's deployment rules (branches and tags) must allow `main`, because
  `mirror-release.yml` runs from `main`; `release.yml` runs from a release tag, so tags stay allowed.
  Give the Environment required reviewers: it is what stands between a dispatch and the registry
  credentials, since the `main` condition in the workflow only concerns the ref that was dispatched.
- Before the next release tag, run `mirror-release.yml` once for a version that is already
  published (for example `v0.2.15`). It exercises the AccessKey, the SDK install and the push
  without touching a release: a first real call during a release would fail after the GHCR version
  tags have been set.

**Copying an older release.** Run **补同步镜像到自有仓库** (`mirror-release.yml`) from `main`, with the
tag, for example `v0.2.15`. It reads `container-images.json` of that Release, which must have been uploaded by the release
workflow, and takes the GHCR image under `ghcr` (every record from v0.2.16 on has it), which must be this
repository's own. The
digest in it must be the one the GHCR version tag has: the run stops otherwise. It then copies its linux/amd64 manifest to `<XB_REGISTRY>/<XB_IMAGE_REPOSITORY>:<tag>`
with the same sign-in and copy steps as `release.yml` (a test keeps their text identical), and writes
the target and the platform manifest's digest in the step summary. The Release and its assets are not
changed, so `container-images.json` keeps pointing at what it pointed at. A tag that already names a
different image is never moved; a re-run over the same copy succeeds.

The server pulls by digest, `<XB_REGISTRY>/<XB_IMAGE_REPOSITORY>@<platform manifest digest>`; see
[the deployment manual](deployment-xiongbao.md), section 7.

### 变量放在哪一级（仓库级 / Environment 级，v0.2.17 起）

GitHub 的 Environment 变量只在声明了该 Environment 的 job 的步骤里看得见；job 级 `if:` 和没有声明
Environment 的 job（比如 G7 的 `clean-deploy.yml`）读到的是空串。v0.2.16 的 mirror 被悄悄跳过、G7 失败，
都是因为这个。现在 `release.yml` 只在声明了 `release` Environment 的 job（`promote` 的第一步、`mirror`、
`github-release`）的步骤里读这些变量，由 `promote` 把「拷不拷到自有仓库」「下载页地址」作为 job 输出交给
后面的 job；`clean-deploy.yml` 不读任何变量，下载页地址由 `release.yml` 作为输入传进去（手动运行 G7 时自己填）。
测试 `scripts/ci/release-workflow.test.mjs` 盯着这条规则。

| 放哪 | 名称 |
| --- | --- |
| 仓库级（必须） | 无：镜像发布流程不需要任何仓库级变量 |
| `release` Environment（放仓库级也能读到，同名时 Environment 优先） | 变量 `XB_REGISTRY`、`XB_IMAGE_REPOSITORY`、`XB_JDCLOUD_REGION`、`XB_JDCLOUD_REGISTRY_NAME`、`XB_DOWNLOAD_BUCKET`、`XB_DOWNLOAD_BASE_URL`、`XB_DOWNLOAD_ENDPOINT`、`XB_DOWNLOAD_REGION` |
| 只放 `release` Environment | secret `XB_JDCLOUD_ACCESS_KEY_ID`、`XB_JDCLOUD_SECRET_ACCESS_KEY`（或 `XB_REGISTRY_USERNAME`、`XB_REGISTRY_PASSWORD`）、`XB_DOWNLOAD_ACCESS_KEY_ID`、`XB_DOWNLOAD_SECRET_ACCESS_KEY` |

- 成对的变量只设了一半（`XB_REGISTRY` 与 `XB_IMAGE_REPOSITORY`，`XB_DOWNLOAD_BUCKET` 与 `XB_DOWNLOAD_BASE_URL`），
  `promote` 在打任何标签之前报错，写明缺的是哪个变量；都没设时 mirror 跳过，步骤摘要和 notice 里写明是有意跳过。
- v0.2.16 为绕过问题加的仓库级 `XB_REGISTRY`、`XB_IMAGE_REPOSITORY` 不再被发布流程读取，可以删掉；留着就必须和
  Environment 里的值一致，免得以后有人以为改它有用。
- 设备端发布 `device-release.yml` 用同一套做法：`publish` 的第一步在 `device-release` Environment 里读
  `XB_DOWNLOAD_BUCKET`、`XB_DOWNLOAD_ENDPOINT`、`XB_DOWNLOAD_REGION`，只设一半就在发布之前报错，再把结果作为
  job 输出交给 `download-page`。所以 `XB_DOWNLOAD_BUCKET` 不需要仓库级的一份，但设备端要上传下载页，这三个变量和
  `XB_DOWNLOAD_ACCESS_KEY_ID`、`XB_DOWNLOAD_SECRET_ACCESS_KEY` 两个 secret 要设在 `device-release` Environment
  （它看不到 `release` Environment 里的值）。设备端仍要求仓库级的只有 `DEVICE_RELEASE_MACOS`、`DEVICE_UPDATER_PUBKEY`、
  `DEVICE_RELEASE_REQUIRE_SIGNED`（job 级 `if:` 和没有 Environment 的 `assemble` 读它们，见人工步骤清单：运维仓库
  `canquedehuiyi-cpu/xiongbao-ops` 的 `human-steps/HUMAN-STEPS.md`）。

### 设备端自动更新（device-release.yml）

设备端（Windows 安装包与 Linux deb）用 Tauri updater 从 GitHub Releases 自动更新，代码在
`desktop-device/src-tauri/src/update.rs`。一次性设置（只需做一次，之后每次发版自动生效）：

1. 在自己电脑的仓库里生成更新签名密钥（只在本机，私钥不进仓库）：
   `cd xiongbao/tools/tauri-cli`，`bun install --frozen-lockfile --ignore-scripts`，
   `node_modules/.bin/tauri signer generate -w <仓库外的路径>/xiongbao-device-updater.key`，按提示设一个密码。
2. 仓库级**变量** `DEVICE_UPDATER_PUBKEY` = `xiongbao-device-updater.key.pub` 的全部内容（公钥，不保密；Linux 构建
   job 没有 Environment，所以必须放仓库级）。
3. `device-release` Environment 的 **secret** `DEVICE_UPDATER_PRIVATE_KEY` = `xiongbao-device-updater.key` 的全部内容，
   `DEVICE_UPDATER_PRIVATE_KEY_PASSWORD` = 第 1 步设的密码（必须有密码：CI 里没有终端可以输入）。
4. 私钥和密码另外安全备份。**丢了就再也发不出已安装设备能接受的更新**，只能让所有人手动重装新密钥的版本。

设好之后：

- Windows、Linux 构建把公钥和更新通道写进应用：`device-vX.Y.Z-rc.N` 标签是**内测通道**（接收之后所有已发布的设备端
  版本，包括预发布），`device-vX.Y.Z` 是**正式通道**（只接收正式版；正式版只有安装包都签过名才会发布，所以已签名的
  安装不会被换成未签名的）。没有 Windows 代码签名之前，请继续用 `-rc` 标签发版。
- `publish` 在 `device-release` Environment 里用私钥给每个安装包签名，核对签名的密钥就是 `DEVICE_UPDATER_PUBKEY`，
  再生成 `latest.json`，和 `.sig` 一起上传到 Release（`SHA256SUMS` 仍只列安装包）。公钥设了、私钥或密码没设，
  `publish` 在发布任何东西之前报错。
- 应用启动约 90 秒后、之后每 6 小时查一次 GitHub 上最新的设备端 Release（`api.github.com`，匿名，每台机器每小时
  远低于 60 次的限额），有更新就下载并校验签名。Windows 在没有桌面操作会话时自动安装并重新打开；Linux 安装 deb 要
  管理员密码，所以在托盘或窗口里点「安装新版本」。托盘与窗口「设备端版本」一行都能手动检查。
- 同一基础版本的不同 rc（如 0.2.22-rc.1 与 rc.2）对应用来说是同一个版本号，不会互相更新：要推送更新就提升
  `package.json` 的版本。
- macOS 版暂不自动更新（需要额外的 `.app.tar.gz`，D5 决定发 macOS 时再加）。
- 没设 `DEVICE_UPDATER_PUBKEY` 时一切照旧：应用里没有更新器，Release 里没有 `latest.json`，说明里写「没有自动更新」。
- 第一个带自动更新的版本需要手动安装一次；之后的版本才会自动推送。

**重跑。** 后面的 job 失败后重跑（Re-run all jobs，或对同一标签手动运行），`image` 先查 GHCR 上的
`sha-<commit>` 和版本标签：已经有了，就用 `gh attestation verify` 核对它的 provenance（本仓库 `release.yml`、
这个提交、GitHub 托管的 runner），对得上就复用那个 digest、不再构建，G1 照样再跑一遍；对不上、两个标签指向
不同 digest、或查不清，就报错停下，不会造一个 `promote` 会拒绝的新 digest。`promote` 不移动不可变标签的规则不变。
`github-release` 之前已经成功过时，它不再因为 Release 已存在而失败：先确认标签在 GitHub 上仍指向这个提交、
Release 上已有的 `container-images.json`（如果有）是这个提交、同一个 GHCR digest 的，再用 `--clobber` 重新上传；
标签指向别的提交或记录对不上就报错，不动那个 Release。
对同一标签手动运行时，`dry_run` 默认是勾选的（true），要真的重跑发布，记得取消勾选、改成 false；
保持勾选只会构建镜像、跑 G1，不推送、不打标签、不发布。

**G7 只测 GHCR。** `clean-deploy.yml` 按 README 原样匿名拉取公开的 GHCR 镜像，核对的是 `container-images.json`
里的 `ghcr`。JCR 是私有的，匿名拉取只会失败，客户从 JCR 拉取本来就要先登录（部署手册 7.1）；JCR 那份由
`mirror` 用凭据回读校验。

## Deploying a release

`container-images.json` pins the digest of the image the release published. Deploy that, not a tag:

```sh
gh release download v0.1.0 --pattern container-images.json
docker run -p 3001:3001 --env-file .env \
  "$(jq -er '(.ghcr // .images.xiongbao).reference' container-images.json)"
```

A tag can be moved to point at a different image; a digest cannot. The same digest that CI smoke
tested is the one that runs, and rolling back is the same command with an earlier version.

On Kubernetes the chart takes the same digest as `image.digest`; see
[charts/xiongbao/README.md](../charts/xiongbao/README.md#pin-the-image-by-digest).

Before deploying, you can check an image is the one this repository built. Every published image
carries its own attestation:

```sh
gh attestation verify oci://ghcr.io/<owner>/<repository>:v0.1.0 -R <owner>/<repository>
```

## What has to be green

`ci.yml` runs on every pull request and every push to `main`, and `release.yml` runs it again on the
tagged commit, in full except its own image build, before it builds anything. It has no single job
that sums up the others, so branch protection should list its jobs as required checks, and a job
added to `ci.yml` is added there too.

`image` matters more than its position suggests. Everything else can pass on a tree whose image
never starts, because nothing else runs the thing that ships. It builds the container, boots it and
runs its checks against the running image. A release builds its own image instead and runs Gate 1
on the pushed digest.

**No secrets are required to release** beyond the built-in `GITHUB_TOKEN`. The `release`
Environment's credentials are read only once our own registry or download page is configured.

## The one thing CI cannot do

The smoke journey in `tests/smoke` is the only check that proves the parts are wired to each other:
the server reaches the supervisor, the supervisor builds a computer, the gateway decides before the
browser acts, and the trail records it. It cannot run in CI, and this is not a gap to be closed
later.

The journey talks to a deployment that is actually up: it reads `/api/capabilities` and
`/api/runtime/info`, mints a thread, and drives a Bot's browser. A hosted runner could hold the
`DATABASE_URL` and `KEY_ENCRYPTION_KEY` that `loadConfig` asks for, but it would also have to hold
the rest of the stack — the Bots, the supervisor, and one real computer per Bot. The `image` check
starts the container with placeholders precisely because nothing is contacted at start-up, and a
container brought up that way is not a deployment the journey can be pointed at.

So it is a step a person takes, on a machine with the stack running, before pushing the release tag:

```sh
bash scripts/start.sh
export XIONGBAO_SMOKE_COOKIE='better-auth.session_token=...'   # from a signed-in browser
bun run test:smoke
```

The session is the second half of "the stack running": the routes the journey proves
are behind `requireUser`, so a run without one answers 401 three times and says nothing about the
release. See [development.md](development.md#quality-checks) for where the cookie comes from.

Record the result on the pull request that sets the version. That is deliberately a person rather
than a robot: it is the one gate that cannot be automated, so it is the one gate worth naming.
