#!/usr/bin/env bash
# Refuses a release unless the checked-out tag is vX.Y.Z, matches package.json,
# lies on main and is the newest version, so that `latest` never goes back.
# Usage: scripts/check-release-tag.sh TAG, with main and all tags fetched.
set -euo pipefail
tag=$1
refuse() { echo "Not released: $1" >&2; exit 1; }

number='(0|[1-9][0-9]*)'
[[ $tag =~ ^v$number\.$number\.$number$ ]] || refuse "the tag $tag is not of the form vX.Y.Z"
version=$(node -p 'require("./package.json").version')
[ "$tag" = "v$version" ] || refuse "the tag is $tag, but package.json says $version"
git merge-base --is-ancestor HEAD origin/main || refuse "the commit of $tag is not on main"
newest=$(git for-each-ref --count=1 --sort=-v:refname --format='%(refname:strip=2)' 'refs/tags/v[0-9]*')
[ "$tag" = "$newest" ] || refuse "$newest is newer than $tag"
echo "$tag can be released"
