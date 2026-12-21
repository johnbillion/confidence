#!/bin/bash
# Builds Confidence.app for release, signs it with a Developer ID, notarizes and staples it, and zips it.
#
#   macos/scripts/release.sh
#
# Needs, once per Mac:
#   - A "Developer ID Application" certificate in the login keychain.
#   - Notary credentials saved under the profile name below:
#       xcrun notarytool store-credentials confidence-notary --apple-id <apple id> --team-id <team id>
#
# Set CONFIDENCE_SIGNING_IDENTITY to pick a certificate when there is more than one, and
# CONFIDENCE_NOTARY_PROFILE to use another saved profile. The result is macos/build/release/Confidence.zip.
set -euo pipefail

cd "$(dirname "$0")/.."
identity="${CONFIDENCE_SIGNING_IDENTITY:-Developer ID Application}"
profile="${CONFIDENCE_NOTARY_PROFILE:-confidence-notary}"
out="build/release"
team=$(security find-identity -v -p codesigning | grep -m1 "$identity" | sed -E 's/.*\(([A-Z0-9]{10})\)".*/\1/')
if [ -z "$team" ]; then
  echo "No \"$identity\" certificate in the keychain." >&2
  exit 1
fi

rm -rf "$out"
mkdir -p "$out"

xcodebuild -project Confidence.xcodeproj -scheme Confidence -configuration Release \
  -derivedDataPath "$out/dd" -archivePath "$out/Confidence.xcarchive" \
  CODE_SIGN_IDENTITY="$identity" DEVELOPMENT_TEAM="$team" CODE_SIGN_STYLE=Manual OTHER_CODE_SIGN_FLAGS=--timestamp \
  archive

cat > "$out/export.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>developer-id</string>
  <key>signingStyle</key><string>manual</string>
  <key>teamID</key><string>$team</string>
</dict>
</plist>
EOF
xcodebuild -exportArchive -archivePath "$out/Confidence.xcarchive" -exportOptionsPlist "$out/export.plist" -exportPath "$out"

codesign --verify --deep --strict "$out/Confidence.app"
ditto -c -k --keepParent "$out/Confidence.app" "$out/Confidence-notarize.zip"
xcrun notarytool submit "$out/Confidence-notarize.zip" --keychain-profile "$profile" --wait
xcrun stapler staple "$out/Confidence.app"
spctl --assess --type execute --verbose "$out/Confidence.app"
ditto -c -k --keepParent "$out/Confidence.app" "$out/Confidence.zip"
echo "Built $out/Confidence.zip"
