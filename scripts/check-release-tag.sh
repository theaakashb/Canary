#!/usr/bin/env bash
# Refuses a release unless the checked-out tag is vX.Y.Z, matches package.json,
# lies on main, is the newest version, so that `latest` never goes back, and is
# still the same tag on the remote: a checkout can bring back a deleted one.
# Usage: scripts/check-release-tag.sh TAG, with main and all tags fetched.
set -euo pipefail
tag=$1
refuse() { echo "Not released: $1" >&2; exit 1; }

number='(0|[1-9][0-9]*)'
form="v$number\.$number\.$number"
[[ $tag =~ ^$form$ ]] || refuse "the tag $tag is not of the form vX.Y.Z"
version=$(node -p 'require("./package.json").version')
[ "$tag" = "v$version" ] || refuse "the tag is $tag, but package.json says $version"
git merge-base --is-ancestor HEAD origin/main || refuse "the commit of $tag is not on main"
newest=$(git tag --list --sort=-v:refname | grep -Ex "$form" | sed -n 1p)
[ "$tag" = "$newest" ] || refuse "$newest is newer than $tag"
# The last line is the commit, also for an annotated tag.
remote=$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" | tail -n1 | cut -f1)
[ "$remote" = "$(git rev-parse HEAD)" ] || refuse "the tag $tag was deleted or moved on the remote"
echo "$tag can be released"
