#!/bin/bash
set -euo pipefail

[[ "${RUNNER_OS:-}" == macOS && "${GITHUB_ACTIONS:-}" == true ]]
: "${CSC_LINK:?}" "${CSC_KEY_PASSWORD:?}" "${APPLE_TEAM_ID:?}" "${APPLE_ID:?}" "${APPLE_PASSWORD:?}"
[[ "$APPLE_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]

work=$(mktemp -d "$RUNNER_TEMP/camp-sign.XXXXXXXX")
keychain="$work/camp.keychain-db"
original=()
while IFS= read -r item; do original+=("$item"); done < <(security list-keychains -d user | sed 's/^ *"//;s/"$//')
cleanup() {
  security list-keychains -d user -s "${original[@]}"
  security delete-keychain "$keychain"
  rm -f "$work/identity.p12" "$work/notary.json"
}
password=$(openssl rand -hex 32)
security create-keychain -p "$password" "$keychain"
trap cleanup EXIT
security unlock-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security list-keychains -d user -s "$keychain" "${original[@]}"
printf '%s' "$CSC_LINK" | base64 -D > "$work/identity.p12"
security import "$work/identity.p12" -k "$keychain" -P "$CSC_KEY_PASSWORD" -T /usr/bin/codesign >/dev/null
unset CSC_LINK CSC_KEY_PASSWORD
rm "$work/identity.p12"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
unset password
identity=$(security find-identity -v -p codesigning "$keychain" |
  awk -F'"' -v team="($APPLE_TEAM_ID)" '$2 ~ /^Developer ID Application:/ && index($2, team) { print $2 }')
[[ -n "$identity" && "$identity" != *$'\n'* ]]
export APPLE_SIGNING_IDENTITY="$identity"

# Node is a resource, not a Tauri sidecar. Sign it before sealing the enclosing .app.
codesign --force --options runtime --timestamp --sign "$identity" --keychain "$keychain" \
  --entitlements scripts/production/node.entitlements.plist apps/desktop/gen/runtime/node
node scripts/bundle-desktop.mjs --signed
images=(dist/Rockfox-Camp-*-macos-*.dmg)
[[ ${#images[@]} == 1 && -f "${images[0]}" ]]
dmg=${images[0]}
codesign --verify --strict "$dmg"
xcrun notarytool submit "$dmg" --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" \
  --password "$APPLE_PASSWORD" --wait --timeout 30m --output-format json > "$work/notary.json"
[[ "$(plutil -extract status raw -o - "$work/notary.json")" == Accepted ]]
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature "$dmg"
