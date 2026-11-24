#!/bin/sh
# Bundles only what a signer's image is built from, for the people running the co-signer and lender.
# A signer can build from this alone, without the app, its tests or anyone's local state.
set -e
cd "$(dirname "$0")/.."
out="${1:-.local/operator-kit/sicara-signer-kit.tar.gz}"
mkdir -p "$(dirname "$out")"
COPYFILE_DISABLE=1 tar -czf "$out" \
  --exclude='target' --exclude='node_modules' --exclude='__pycache__' --exclude='.DS_Store' \
  .dockerignore docs/operators.md docker/participant crates/sicara-native \
  cli/participant.ts cli/join.ts cli/companion.ts cli/sweep.ts cli/attest.ts cli/relay.ts \
  packages
echo "$out"
