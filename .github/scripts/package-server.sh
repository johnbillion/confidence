#!/bin/bash
# Packages the server, the built web app and the production dependencies into a tarball that
# unpacks to confidence/. Run it from the repository root after `npm ci` and `npm run build`.
# It removes the dev dependencies from node_modules.
#
#   .github/scripts/package-server.sh <output.tar.gz>
set -euo pipefail

out="$1"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

npm prune --omit=dev
mkdir -p "$stage/confidence/server" "$stage/confidence/web"
cp -a package.json package-lock.json node_modules "$stage/confidence/"
cp -a server/package.json server/bin server/src "$stage/confidence/server/"
cp -a web/package.json web/dist "$stage/confidence/web/"
tar -czf "$out" -C "$stage" confidence
