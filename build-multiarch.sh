#!/bin/bash
# Builds and pushes a multi-arch image by hand. The CI workflow does the same on every push to main.
# Usage: ./build-multiarch.sh [image]   (default: ghcr.io/richamillion/composenursery:latest)
set -euo pipefail

IMAGE="${1:-ghcr.io/richamillion/composenursery:latest}"

docker buildx build --push --platform linux/amd64,linux/arm64 --tag "$IMAGE" .
