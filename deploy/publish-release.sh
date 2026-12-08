#!/usr/bin/env bash
set -euo pipefail

notes="$RUNNER_TEMP/meme-forge-release-notes.md"
node deploy/release-metadata.mjs "$notes"

installer="MemeForge-$APP_VERSION-windows-x64-setup.exe"
source_archive="MemeForge-$APP_VERSION-source.zip"
test -s "release/$installer"
git archive --format=zip --prefix="MemeForge-$TAG/" --output="release/$source_archive" HEAD

if ! release=$(gh release view "$TAG" --json databaseId,isDraft); then
  flags=(--draft --verify-tag --title "Meme Forge $TAG" --notes-file "$notes")
  if [[ "$TAG" == *-* ]]; then
    flags+=(--prerelease)
  fi
  gh release create "$TAG" "${flags[@]}"
  release=$(gh release view "$TAG" --json databaseId,isDraft)
fi
release_id=$(jq -r '.databaseId' <<< "$release")
draft=$(jq -r '.isDraft' <<< "$release")

image="ghcr.io/${GITHUB_REPOSITORY,,}:$TAG"
printf '%s' "$GH_TOKEN" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
if [[ "$draft" == true ]]; then
  gzip -dc image/meme-forge-linux-amd64.tar.gz | docker load
  docker tag meme-forge:release-build "$image"
  docker push "$image"
fi
digest=$(docker buildx imagetools inspect "$image" --format '{{.Manifest.Digest}}')
if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "无法读取 GHCR 镜像摘要：$image" >&2
  exit 1
fi
sed "s|^    image:.*$|    image: $image@$digest|" compose.yaml > release/compose.yaml
docker compose -f release/compose.yaml config --images | grep -Fx "$image@$digest"
(
  cd release
  sha256sum "$installer" compose.yaml "$source_archive" > SHA256SUMS.txt
  sha256sum -c SHA256SUMS.txt
)

list_assets() {
  gh api "repos/$GITHUB_REPOSITORY/releases/$release_id/assets"
}

check_assets() {
  local uploaded=$1
  local allow_upload=$2
  local name checksum asset
  for name in "$installer" compose.yaml "$source_archive" SHA256SUMS.txt; do
    checksum=$(sha256sum "release/$name" | cut -d' ' -f1)
    asset=$(jq -r --arg name "$name" '.[] | select(.name == $name) | "\(.state) \(.digest)"' <<< "$uploaded")
    if [[ "$asset" == "uploaded sha256:$checksum" ]]; then
      continue
    fi
    if [[ -z "$asset" && "$allow_upload" == true ]]; then
      gh release upload "$TAG" "release/$name"
      continue
    fi
    echo "GitHub Release 附件缺失或摘要不符：$name" >&2
    return 1
  done
}

uploaded=$(list_assets)
check_assets "$uploaded" "$draft"
if [[ "$draft" == true ]]; then
  uploaded=$(list_assets)
  check_assets "$uploaded" false
  if [[ "$TAG" == *-* ]]; then
    gh release edit "$TAG" --draft=false --latest=false
  else
    gh release edit "$TAG" --draft=false --latest
  fi
fi
gh release view "$TAG" --json url --jq '.url'
