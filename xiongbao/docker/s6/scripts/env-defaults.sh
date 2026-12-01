#!/bin/sh
# The image's defaults, for the container's own environment. Runs as a oneshot before everything that
# reads the environment, because s6 services see only what is in this directory.
#
# THE IMAGE'S DEFAULTS COME FIRST AND COUNT LEAST. Each `<X>=<value>` line of the defaults file
# (`#` starts a comment) is written as XIONGBAO_<X> only when XIONGBAO_<X> is not set. As an image ENV it
# would win over a customer's own setting: RLS_ENFORCE=warn turned back into refuse.
# An entry right after a line that is exactly `#third-party` is a third party's own variable name and has no
# XIONGBAO_ counterpart: it is written as it is, only when that name is not set.
# A missing defaults file is skipped.
#
# Usage: env-defaults.sh [dir] [defaults-file]
#   dir            default /run/s6/container_environment
#   defaults-file  default /etc/xiongbao/defaults.env (s6 passes neither; the tests pass both)
set -eu
dir=${1:-/run/s6/container_environment}
defaults=${2:-/etc/xiongbao/defaults.env}
[ -d "$dir" ] || exit 0
if [ -f "$defaults" ]; then
  own=
  while IFS= read -r entry || [ -n "$entry" ]; do
    case $entry in
      '#third-party') own=1; continue ;;
      '' | '#'*) continue ;;
    esac
    suffix=${entry%%=*}
    [ -n "$suffix" ] && [ "$suffix" != "$entry" ] || { own=; continue; }
    if [ -n "$own" ]; then
      own=
      [ -e "$dir/$suffix" ] || printf %s "${entry#*=}" > "$dir/$suffix"
      continue
    fi
    [ -e "$dir/XIONGBAO_$suffix" ] || printf %s "${entry#*=}" > "$dir/XIONGBAO_$suffix"
  done < "$defaults"
fi
