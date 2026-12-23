#!/bin/bash
# Builds the Tauri Confidence.app for release, signs it with a Developer ID, notarizes and staples
# it, and zips it. Run on a Mac from anywhere in the repository:
#
#   tauri/scripts/release-mac.sh
#
# Needs, once per Mac (the same as the Swift app's macos/scripts/release.sh):
#   - A "Developer ID Application" certificate in the login keychain.
#   - Notary credentials saved under the profile name below:
#       xcrun notarytool store-credentials confidence-notary --apple-id <apple id> --team-id <team id>
#   - Node and Rust, and `npm ci` run (it installs the Tauri CLI).
#
# Set CONFIDENCE_SIGNING_IDENTITY to pick a certificate when there is more than one, and
# CONFIDENCE_NOTARY_PROFILE to use another saved profile. Set CONFIDENCE_NOTARY_KEYCHAIN when the
# profile is saved in a keychain other than the login keychain. Set CONFIDENCE_VERSION (1.2.3) and
# CONFIDENCE_BUILD (a whole number that goes up with each release) to stamp the app's version.
# The result is tauri/build/release/Confidence.zip.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
identity="${CONFIDENCE_SIGNING_IDENTITY:-Developer ID Application}"
profile="${CONFIDENCE_NOTARY_PROFILE:-confidence-notary}"
out="$root/tauri/build/release"
config=()
if [ -n "${CONFIDENCE_VERSION:-}" ]; then
  build="${CONFIDENCE_BUILD:?Set CONFIDENCE_BUILD with CONFIDENCE_VERSION}"
  config+=(--config "{\"version\":\"$CONFIDENCE_VERSION\",\"bundle\":{\"macOS\":{\"bundleVersion\":\"$build\"}}}")
fi
notary_keychain=()
if [ -n "${CONFIDENCE_NOTARY_KEYCHAIN:-}" ]; then
  notary_keychain+=(--keychain "$CONFIDENCE_NOTARY_KEYCHAIN")
fi

# The full name, as Tauri wants it: "Developer ID Application: Name (TEAMID)".
name=$(security find-identity -v -p codesigning | grep -m1 "$identity" | sed -E 's/.*"(.*)"/\1/' || true)
if [ -z "$name" ]; then
  echo "No \"$identity\" certificate in the keychain." >&2
  exit 1
fi

rm -rf "$out"
mkdir -p "$out"

npm --prefix "$root" run build -w web
cd "$root/tauri"
APPLE_SIGNING_IDENTITY="$name" npx tauri build --bundles app ${config[@]+"${config[@]}"}
app="$root/tauri/target/release/bundle/macos/Confidence.app"

codesign --verify --deep --strict "$app"
ditto -c -k --keepParent "$app" "$out/Confidence-notarize.zip"
xcrun notarytool submit "$out/Confidence-notarize.zip" --keychain-profile "$profile" ${notary_keychain[@]+"${notary_keychain[@]}"} --wait
xcrun stapler staple "$app"
spctl --assess --type execute --verbose "$app"
ditto -c -k --keepParent "$app" "$out/Confidence.zip"
echo "Built $out/Confidence.zip"
