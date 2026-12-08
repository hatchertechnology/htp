#!/usr/bin/env bash
# Builds the Rust API image from the committed tree and pushes it to an OCI registry.
#
#   HTP_REGISTRY=<registry host> scripts/push-api-image.sh
#
# Pushes <registry>/htp/htp-api:<git-sha> and tags the same digest
# deploy-<UTC date>-<sha7> (registry retention keeps deploy-* tags), then prints
# the image digest (sha256:...) as the last line of stdout. Deploy by digest.
#
# The build context is `git archive HEAD`, so untracked or ignored files never
# reach the image; uncommitted changes to tracked files are refused. Registry
# credentials come from an earlier `podman login` / `docker login`; this script
# never takes a password. CONTAINER_TOOL selects podman (default) or docker.
set -euo pipefail

: "${HTP_REGISTRY:?set HTP_REGISTRY to the registry host (e.g. registry.example.com)}"
TOOL=${CONTAINER_TOOL:-podman}
REPO=${HTP_IMAGE_REPO:-htp/htp-api}
root=$(git rev-parse --show-toplevel)
cd "$root"

if ! git diff --quiet HEAD --; then
  echo "refusing: uncommitted changes to tracked files (the image is built from HEAD)" >&2
  exit 1
fi
sha=$(git rev-parse HEAD)
image="$HTP_REGISTRY/$REPO"
deploy_tag="deploy-$(date -u +%Y%m%d)-${sha:0:7}"

ctx=$(mktemp -d)
trap 'rm -rf -- "$ctx"' EXIT
git archive --format=tar HEAD | tar -x -C "$ctx"

echo "building $image:$sha from $(git log -1 --format='%h %s')" >&2
"$TOOL" build --pull -f "$ctx/apps/api/Dockerfile" -t "$image:$sha" -t "$image:$deploy_tag" "$ctx" >&2

digestfile="$ctx/digest"
"$TOOL" push --digestfile "$digestfile" "$image:$sha" >&2
"$TOOL" push "$image:$deploy_tag" >&2
digest=$(cat "$digestfile")
case $digest in sha256:*) ;; *) echo "no digest from push" >&2; exit 1 ;; esac

echo "pushed $image:$sha and :$deploy_tag" >&2
echo "$digest"
