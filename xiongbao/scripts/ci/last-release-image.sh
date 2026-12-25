#!/usr/bin/env bash
# The image of the last published server release, as `ghcr.io/…@sha256:…`, for the rehearsals that upgrade
# from it and go back to it.
#
#   bash scripts/ci/last-release-image.sh [<version being released>]
#
# With a version, the newest release older than it: a release that is run again already has a Release of its
# own. Prints the reference on stdout and the tag on stderr. Needs gh, with GH_TOKEN and GITHUB_REPOSITORY set.
set -euo pipefail
before=${1:-}
tags=$(gh api "repos/$GITHUB_REPOSITORY/releases?per_page=100" \
  --jq '.[] | select((.draft or .prerelease) | not) | .tag_name | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))' | sort -V)
if [ -n "$before" ]; then
  before="v${before#v}"
  before="${before%%-*}"
  tags=$({ printf '%s\n' "$tags" | grep -vxF "$before"; echo "$before"; } | sort -V | sed "/^${before//./\\.}\$/,\$d")
fi
tag=$(printf '%s\n' "$tags" | tail -n 1)
if [ -z "$tag" ]; then
  echo "::error::No published release${before:+ older than $before} to rehearse with" >&2
  exit 1
fi
record=$(mktemp -d)
trap 'rm -rf "$record"' EXIT
gh release download "$tag" -R "$GITHUB_REPOSITORY" --pattern container-images.json --dir "$record"
reference=$(jq -er '.ghcr.reference' "$record/container-images.json")
if [[ ! "$reference" =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::$tag's container-images.json has no GHCR digest: '$reference'" >&2
  exit 1
fi
echo "last release: $tag" >&2
echo "$reference"
