#!/usr/bin/env bash
# Joins the checked images into one and pushes it as X.Y.Z, X.Y and latest,
# with X.Y.Z from package.json. Prints the digest of the joined image.
# Expects the OCI folders images/image-amd64 and images/image-arm64.
# Usage: scripts/publish-image.sh REPOSITORY
set -euo pipefail
repository=$1
version=$(jq -r .version package.json)
tags=("$version" "${version%.*}" latest)

docker buildx imagetools create "${tags[@]/#/--tag=$repository:}" --metadata-file joined.json \
  oci-layout://images/image-amd64 oci-layout://images/image-arm64 >&2
digest=$(jq -er '."containerimage.descriptor".digest' joined.json)

# What the registry now holds: every tag is this image, and it has both platforms.
for tag in "${tags[@]}"; do
  docker buildx imagetools inspect --raw "$repository:$tag" > pushed.json
  echo "$repository:$tag sha256:$(sha256sum < pushed.json | cut -d' ' -f1)" >&2
  echo "${digest#sha256:}  pushed.json" | sha256sum --check --quiet >&2
  jq -e '[.manifests[].platform | "\(.os)/\(.architecture)"] | sort == ["linux/amd64", "linux/arm64"]' pushed.json >&2
done
echo "$digest"
