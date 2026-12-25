#!/usr/bin/env bash
# 从一个提交做测试镜像和测试程序包，谁在哪台机器上做出来都一样。不推送，不发布。
#
#   bash scripts/ci/test-program.sh <输出目录> [提交，默认 HEAD]
#
# 1. 只拿这个提交里的文件，按它自己的 Dockerfile 构建镜像 xiongbao-test:<程序提交前八位>。
# 2. 从镜像里取出会随提交变的七个目录，打成 overlay-<程序提交前八位>.tar.xz。联调测试站不在服务器上构建，
#    它把这个包只读盖在依赖相同的已发布镜像上（熊宝 AIGC 仓库 deploy/labtest），所以包里就是镜像里的那些字节。
# 3. 写下校验值：PROGRAM 是两个提交号和包内容的校验值，FILES 是每个文件的。
#
# 「程序提交」是最后一次改到程序的提交：只改服务端测试、文档和 CI 的提交做出来的程序一样，号也不变。界面的测试算程序：
# 生成样式时会扫到它们，里面写的类名也会进样式文件。
# 要在完整的 git 仓库里跑（不能是浅克隆），需要 Docker、git 和 xz。
set -euo pipefail

[ $# -ge 1 ] || { echo "用法：bash scripts/ci/test-program.sh <输出目录> [提交]" >&2; exit 2; }
mkdir -p "$1"
out=$(cd "$1" && pwd)
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
from=$(git -C "$root" rev-parse --verify "${2:-HEAD}^{commit}")
[ "$(git -C "$root" rev-parse --is-shallow-repository)" = false ] || { echo "浅克隆里认不出程序提交" >&2; exit 1; }
commit=$(git -C "$root" log -1 --format=%H "$from" -- xiongbao \
  ':(exclude)xiongbao/docs' ':(exclude)xiongbao/CHANGELOG.md' ':(exclude)xiongbao/scripts/ci' \
  ':(exclude)xiongbao/server/tests')
short=${commit:0:8}
image=xiongbao-test:$short
# 联调安装包认的就是这几个目录，见 deploy/labtest/setup.sh。
parts=(server/dist server/drizzle server/scripts app/dist shared toolkit examples)

work=$(mktemp -d)
box=
cleanup() {
  [ -z "$box" ] || docker rm -f "$box" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

mkdir "$work/source" "$work/program"
git -C "$root" archive "$from" xiongbao | tar -x -C "$work/source" --strip-components=1
# TEST_PROGRAM_BUILD_ARGS：额外的 docker build 参数，例如 --no-cache-filter。
read -ra extra <<<"${TEST_PROGRAM_BUILD_ARGS:-}"
docker build "${extra[@]}" -t "$image" "$work/source"

box=$(docker create "$image")
for part in "${parts[@]}"; do
  mkdir -p "$work/program/$(dirname "$part")"
  docker cp -q "$box:/app/$part" "$work/program/$part"
done
printf '%s\n' "$commit" >"$work/program/server/dist/PR159_COMMIT"
chmod -R u=rwX,go=rX "$work/program"

(cd "$work/program" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) >"$out/FILES"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=gnu -C "$work/program" -cf "$work/program.tar" "${parts[@]}"
xz -9e -T1 -c "$work/program.tar" >"$out/overlay-$short.tar.xz"
{
  echo "程序提交=$commit"
  echo "构建时的提交=$from"
  echo "包内容校验值=$(sha256sum "$work/program.tar" | cut -d' ' -f1)"
  echo "依赖清单校验值=$(docker run --rm --entrypoint sha256sum "$image" /app/bun.lock | cut -d' ' -f1)"
} >"$out/PROGRAM"
# 压缩包的校验值和 xz 的版本有关；两边不一样时比「包内容校验值」，它只看解开后的内容。
(cd "$out" && sha256sum "overlay-$short.tar.xz" >SHA256SUMS)
cat "$out/PROGRAM" "$out/SHA256SUMS"
echo "测试镜像：$image"
