#!/bin/bash
# Copyright (c) 2026 dev4fun. All rights reserved.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License, version 2.0,
# as published by the Free Software Foundation.
#
# This program is designed to work with certain software (including
# but not limited to OpenSSL) that is licensed under separate terms, as
# designated in a particular file or component or in included license
# documentation.  The authors of MySQL hereby grant you an additional
# permission to link the program and your derivative works with the
# separately licensed software that they have either included with
# the program or referenced in the documentation.
# This program is distributed in the hope that it will be useful,  but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

set -euo pipefail
source_dir=$1
image=$2
bundle="$source_dir/SQLStudio2.app"

if [[ ${SQLSTUDIO_PACKAGE_PHASE:-} == sign ]]; then
    : "${MACOS_P12_BASE64:?}" "${MACOS_P12_PASSWORD:?}" "${APPLE_ID:?}" "${APPLE_PASSWORD:?}" "${APPLE_TEAM_ID:?}"
    # security prints one quoted path per line. Preserve spaces and search order.
    previous=$(security list-keychains -d user | sed 's/^[[:space:]]*"//;s/"$//')
    set_search_list() {
        local path
        while IFS= read -r path; do
            [[ -n $path ]] || continue
            set -- "$@" "$path"
        done <<< "$previous"
        security list-keychains -d user -s "$@"
    }
    temp=$(mktemp -d)
    keychain="$temp/signing.keychain-db"
    cleanup() {
        local result=$?
        security delete-keychain "$keychain" || true
        set_search_list || result=1
        rm -rf "$temp"
        exit "$result"
    }
    trap cleanup EXIT
    password=$(openssl rand -hex 32)
    security create-keychain -p "$password" "$keychain"
    set_search_list "$keychain"
    security set-keychain-settings -lut 7200 "$keychain"
    security unlock-keychain -p "$password" "$keychain"
    printf '%s' "$MACOS_P12_BASE64" | base64 -D > "$temp/cert.p12"
    security import "$temp/cert.p12" -k "$keychain" -P "$MACOS_P12_PASSWORD" -T /usr/bin/codesign >/dev/null
    rm "$temp/cert.p12"
    unset MACOS_P12_BASE64 MACOS_P12_PASSWORD
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
    identity=$(security find-identity -v -p codesigning "$keychain" | awk '/"Developer ID Application:/ {print $2}')
    [[ $identity =~ ^[0-9A-Fa-f]{40}$ ]] || { echo 'Expected one Developer ID Application identity.' >&2; exit 1; }

    # The interpreter and native wheels under Resources are not nested code
    # locations that codesign discovers automatically. Sign them inside out.
    sign=(codesign --force --keychain "$keychain" --sign "$identity" --timestamp)
    find "$bundle/Contents/Resources/runtime" -type f -exec file -N {} + |
        sed -n 's/: *Mach-O .*//p' > "$temp/binaries"
    test -s "$temp/binaries"
    while IFS= read -r binary; do
        "${sign[@]}" --options runtime "$binary"
    done < "$temp/binaries"
    "${sign[@]}" --options runtime "$bundle"
    codesign --verify --deep --strict "$bundle"
else
    codesign --force --deep --sign - "$bundle"
fi

hdiutil create -volname SQLStudio2 -srcfolder "$source_dir" -ov -format UDZO "$image"

if [[ ${SQLSTUDIO_PACKAGE_PHASE:-} == sign ]]; then
    "${sign[@]}" "$image"
    auth=(--apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID")
    if ! xcrun notarytool submit "$image" --wait --timeout 30m --output-format json \
        "${auth[@]}" > "$temp/result.json" ||
        ! status=$(plutil -extract status raw -o - "$temp/result.json") || [[ $status != Accepted ]]; then
        echo "Notarization failed." >&2
        if id=$(plutil -extract id raw -o - "$temp/result.json"); then
            xcrun notarytool log "$id" "${auth[@]}" >&2
        fi
        exit 1
    fi
    xcrun stapler staple "$image"
    xcrun stapler validate "$image"
    spctl --assess --type open --context context:primary-signature "$image"
fi
