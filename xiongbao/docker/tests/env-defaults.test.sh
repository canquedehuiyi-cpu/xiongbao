#!/bin/sh
# env-defaults.sh against a temp directory standing in for /run/s6/container_environment.
# Runs on the CI host, no image needed:  sh docker/tests/env-defaults.test.sh
# As root and as any other user alike: it only reads and writes files in the directory it is given.
# Any failed assertion exits 1.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
SCRIPT=$HERE/../s6/scripts/env-defaults.sh
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
rc=0

fail() { echo "FAIL: $1" >&2; rc=1; }
NO_DEFAULTS=$T/no-such-defaults.env
# Compare a file's exact bytes: s6 container_environment files carry no trailing newline.
expect_file() { # dir name value
  if [ ! -f "$1/$2" ]; then fail "$2 missing"; return; fi
  got=$(cat "$1/$2")
  [ "$got" = "$3" ] || fail "$2 is '$got', wanted '$3'"
}

# Cases 2 and 6 are about the operator's settings alone: they name a defaults file that does not exist, so the
# script reads no defaults, on the CI host and inside the image (which has /etc/xiongbao/defaults.env).
# 2. the deployment's own settings are left as they are, silently, and nothing is added
d=$T/new; mkdir "$d"
printf %s http://new > "$d/XIONGBAO_PUBLIC_URL"
err=$(sh "$SCRIPT" "$d" "$NO_DEFAULTS" 2>&1 >/dev/null) || fail "own settings: exited non-zero"
expect_file "$d" XIONGBAO_PUBLIC_URL http://new
[ "$(ls "$d" | wc -l)" -eq 1 ] || fail "own settings: created files: $(ls "$d" | tr '\n' ' ')"
[ -z "$err" ] || fail "own settings: warned: $err"

# 6. missing directory is a no-op, not a failure that would block container start
sh "$SCRIPT" "$T/nonexistent" "$NO_DEFAULTS" 2>/dev/null || fail "missing directory exited non-zero"

# 7. the env file the JD cloud deployment runs on (names as measured 2026-11-24; values made up): starts, silently, with the image's defaults under it
d=$T/delivery; mkdir "$d"
printf %s https://work.example.cn > "$d/XIONGBAO_PUBLIC_URL"
printf %s refuse > "$d/XIONGBAO_RLS_ENFORCE"
printf %s false > "$d/XIONGBAO_SELF_HOST_BANNER"
printf %s true > "$d/XIONGBAO_SINGLE_USER"
printf %s 3773 > "$d/XIONGBAO_CONTENT_PORT"
err=$(sh "$SCRIPT" "$d" "$HERE/../defaults.env" 2>&1 >/dev/null) || fail "delivery env exited non-zero: $err"
expect_file "$d" XIONGBAO_PUBLIC_URL https://work.example.cn
expect_file "$d" XIONGBAO_IN_CONTAINER true
[ -z "$err" ] || fail "delivery env warned: $err"

# --- Image defaults (docker/defaults.env, L1-10): the lowest priority, written only when the setting is not set.
DEFAULTS=$HERE/../defaults.env

# 9. not set: the default lands under the XIONGBAO_ name
d=$T/defaults-none; mkdir "$d"
err=$(sh "$SCRIPT" "$d" "$DEFAULTS" 2>&1 >/dev/null) || fail "not set: exited non-zero"
expect_file "$d" XIONGBAO_RLS_ENFORCE refuse
expect_file "$d" XIONGBAO_SELF_HOST_BANNER false
expect_file "$d" XIONGBAO_IN_CONTAINER true
[ -z "$err" ] || fail "not set: warned: $err"

# 10. set: it stays, and the default does not touch it
d=$T/defaults-new; mkdir "$d"
printf %s warn > "$d/XIONGBAO_RLS_ENFORCE"
err=$(sh "$SCRIPT" "$d" "$DEFAULTS" 2>&1 >/dev/null) || fail "XIONGBAO_RLS_ENFORCE=warn set: exited non-zero"
expect_file "$d" XIONGBAO_RLS_ENFORCE warn
[ -z "$err" ] || fail "XIONGBAO_RLS_ENFORCE=warn set: warned: $err"

# 11. no defaults file: nothing written, no error
d=$T/defaults-missing; mkdir "$d"
err=$(sh "$SCRIPT" "$d" "$T/no-such-defaults.env" 2>&1 >/dev/null) || fail "defaults.env missing: exited non-zero"
[ "$(ls "$d" | wc -l)" -eq 0 ] || fail "defaults.env missing: wrote $(ls "$d")"
[ -z "$err" ] || fail "defaults.env missing: warned: $err"

# 12. a defaults file's comments and blank lines are skipped; a value keeps everything after the first =
d=$T/defaults-format; mkdir "$d"
printf '%s\n' '# a comment' '' 'SOME_URL=http://x/?a=b' > "$T/format.env"
sh "$SCRIPT" "$d" "$T/format.env" 2>/dev/null || fail "defaults format: exited non-zero"
expect_file "$d" XIONGBAO_SOME_URL "http://x/?a=b"
[ "$(ls "$d" | wc -l)" -eq 1 ] || fail "defaults format: wrote $(ls "$d" | tr '\n' ' ')"

# 13. a build identity the image's build wrote into the defaults file (Dockerfile, BUILD_<X>): the
#     deployment's own identity wins; without one, the image's applies
cat "$DEFAULTS" > "$T/build.env"
printf '%s\n' 'BUILD_VERSION=v2' >> "$T/build.env"
d=$T/build-own; mkdir "$d"
printf %s v1 > "$d/XIONGBAO_BUILD_VERSION"
sh "$SCRIPT" "$d" "$T/build.env" 2>/dev/null || fail "build identity, own set: exited non-zero"
expect_file "$d" XIONGBAO_BUILD_VERSION v1
d=$T/build-none; mkdir "$d"
sh "$SCRIPT" "$d" "$T/build.env" 2>/dev/null || fail "build identity, none set: exited non-zero"
expect_file "$d" XIONGBAO_BUILD_VERSION v2

# 14. a third party's own variable (docker/defaults.env, appendix A row 7): written as it is when unset, never
#     under a XIONGBAO_ name, and the deployment's own value is left alone
d=$T/third-party-none; mkdir "$d"
sh "$SCRIPT" "$d" "$DEFAULTS" 2>/dev/null || fail "third-party default, none set: exited non-zero"
expect_file "$d" DO_NOT_TRACK 1
[ ! -e "$d/XIONGBAO_DO_NOT_TRACK" ] || fail "third-party default: XIONGBAO_ copy was written"
d=$T/third-party-set; mkdir "$d"
printf %s 0 > "$d/DO_NOT_TRACK"
sh "$SCRIPT" "$d" "$DEFAULTS" 2>/dev/null || fail "third-party default, set to 0: exited non-zero"
expect_file "$d" DO_NOT_TRACK 0

[ "$rc" -eq 0 ] && echo "env-defaults.sh: all passed"
exit "$rc"
