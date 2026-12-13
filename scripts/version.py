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
# This program is distributed in the hope that it will be useful, but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

"""Check or update the version declarations used by release builds."""

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NUMBER = r"(?:0|[1-9][0-9]*)"
PRERELEASE_ID = rf"(?:{NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
BUILD_ID = r"[0-9A-Za-z-]+"
SEMVER = re.compile(
    rf"(?P<numeric>{NUMBER}\.{NUMBER}\.{NUMBER})"
    rf"(?:-{PRERELEASE_ID}(?:\.{PRERELEASE_ID})*)?"
    rf"(?:\+{BUILD_ID}(?:\.{BUILD_ID})*)?"
)

# Target the declarations in their existing formats so comments, dependency
# versions, and the macOS build number are preserved byte for byte.
JSON_VERSION = r'"version"[ \t]*:[ \t]*"(?P<value>[^"\r\n]*)"'
DECLARATIONS = {
    "web/package.json": {"version": r"^  " + JSON_VERSION},
    "web/package-lock.json": {
        "version": r"^  " + JSON_VERSION,
        'packages[""].version': (
            r'^    ""[ \t]*:[ \t]*\{[ \t]*\r?\n'
            r'(?:      "name"[^\r\n]*\r?\n)?      ' + JSON_VERSION
        ),
    },
    "hosts/macos/Info.plist": {
        "CFBundleShortVersionString": (
            r"<key>CFBundleShortVersionString</key>\s*<string>(?P<value>[^<]*)</string>"
        ),
    },
    "hosts/linux/meson.build": {
        "project version": r"^project\([^)]*\bversion\s*:\s*'(?P<value>[^']*)'",
    },
    "backend/app/main.py": {
        "FastAPI version": r'^app = FastAPI\([^)]*\bversion\s*=\s*"(?P<value>[^"]*)"',
    },
}


def numeric_version(version: str) -> str:
    """Validate SemVer and return its major, minor, and patch components."""
    match = SEMVER.fullmatch(version)
    if match is None:
        raise ValueError(f"{version!r} is not a valid SemVer version")
    return match["numeric"]


def read_version(root: Path) -> str:
    """Read and validate the repository version."""
    version = (root / "VERSION").read_text(encoding="utf-8").removesuffix("\n")
    numeric_version(version)
    return version


def check_versions(root: Path) -> bool:
    """Report each declaration that differs from VERSION."""
    version = read_version(root)
    numeric = numeric_version(version)
    valid = True
    for filename, declarations in DECLARATIONS.items():
        try:
            document = (root / filename).read_text(encoding="utf-8")
        except (OSError, UnicodeError) as error:
            print(f"{filename}: {error}", file=sys.stderr)
            valid = False
            continue
        for field, pattern in declarations.items():
            matches = list(re.finditer(pattern, document, re.MULTILINE))
            expected = numeric if field == "CFBundleShortVersionString" else version
            if len(matches) != 1:
                print(f"{filename}: expected exactly one {field} declaration", file=sys.stderr)
                valid = False
            elif matches[0]["value"] != expected:
                print(
                    f"{filename}: {field} is {matches[0]['value']!r}; expected {expected!r}",
                    file=sys.stderr,
                )
                valid = False
    return valid


def set_version(root: Path, version: str) -> None:
    """Replace version values while preserving the surrounding file contents."""
    numeric = numeric_version(version)
    updates: dict[Path, str] = {}
    for filename, declarations in DECLARATIONS.items():
        path = root / filename
        with path.open(encoding="utf-8", newline="") as stream:
            original = stream.read()
        document = original
        for field, pattern in declarations.items():
            matches = list(re.finditer(pattern, document, re.MULTILINE))
            if len(matches) != 1:
                raise ValueError(f"{filename}: expected exactly one {field} declaration")
            start, end = matches[0].span("value")
            replacement = numeric if field == "CFBundleShortVersionString" else version
            document = document[:start] + replacement + document[end:]
        if document != original:
            updates[path] = document

    version_path = root / "VERSION"
    with version_path.open(encoding="utf-8", newline="") as stream:
        original_version = stream.read()
    _, ending, _ = original_version.partition("\r\n" if "\r\n" in original_version else "\n")
    if version + ending != original_version:
        updates[version_path] = version + ending

    for path, document in updates.items():
        path.write_text(document, encoding="utf-8", newline="")


def main(argv: list[str] | None = None, *, root: Path = ROOT) -> int:
    """Run the version command and return its exit status."""
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check", help="check the app's version declarations")
    commands.add_parser("set", help="update VERSION and the app's declarations").add_argument(
        "version"
    )
    commands.add_parser("tag-check", help="verify a release tag against VERSION").add_argument(
        "tag"
    )
    args = parser.parse_args(argv)

    try:
        if args.command == "check":
            return 0 if check_versions(root) else 1
        if args.command == "set":
            set_version(root, args.version)
        else:
            expected = f"v{read_version(root)}"
            if args.tag != expected:
                raise ValueError(f"tag {args.tag!r} does not match {expected!r}")
    except (OSError, UnicodeError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
