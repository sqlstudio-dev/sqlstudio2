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
import ast
import io
import os
import re
import stat
import sys
import tokenize
from dataclasses import dataclass
from pathlib import Path
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[1]
NUMBER = r"(?:0|[1-9][0-9]*)"
PRERELEASE_ID = rf"(?:{NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
BUILD_ID = r"[0-9A-Za-z-]+"
SEMVER = re.compile(
    rf"(?P<numeric>{NUMBER}\.{NUMBER}\.{NUMBER})"
    rf"(?:-{PRERELEASE_ID}(?:\.{PRERELEASE_ID})*)?"
    rf"(?:\+{BUILD_ID}(?:\.{BUILD_ID})*)?"
)
RELEASE_BRANCH = re.compile(rf"(?:release|hotfix)/(?P<version>{NUMBER}\.{NUMBER}\.{NUMBER})")

# Target the declarations in their existing formats so comments, dependency
# versions, and the macOS build number are preserved byte for byte.
JSON_VERSION = r'"version"[ \t]*:[ \t]*"(?P<value>[^"\r\n]*)"'
FASTAPI_PATH = "backend/app/main.py"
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
}
VERSION_FILES = (*DECLARATIONS, FASTAPI_PATH)


@dataclass(frozen=True)
class Declaration:
    """A version value and the source range that can be replaced."""

    field: str
    value: str
    start: int
    end: int


def numeric_version(version: str) -> str:
    """Validate SemVer and return its major, minor, and patch components."""
    match = SEMVER.fullmatch(version)
    if match is None:
        raise ValueError(f"{version!r} is not a valid SemVer version")
    numeric = match["numeric"]
    if any(len(part) > 5 or int(part) > 65_534 for part in numeric.split(".")):
        raise ValueError(f"{version!r}: Windows assembly version components must be at most 65534")
    return numeric


def read_version(root: Path) -> str:
    """Read and validate the repository version."""
    version = (root / "VERSION").read_text(encoding="utf-8").removesuffix("\n")
    numeric_version(version)
    return version


def fastapi_declaration(document: str) -> Declaration:
    """Find the version literal in the FastAPI call assigned to the module-level app."""
    try:
        tree = ast.parse(document, filename=FASTAPI_PATH)
    except SyntaxError as error:
        raise ValueError(f"{FASTAPI_PATH}:{error.lineno}: {error.msg}") from error
    calls: list[ast.Call] = []
    for statement in tree.body:
        if isinstance(statement, ast.Assign):
            targets = statement.targets
        elif isinstance(statement, ast.AnnAssign):
            targets = [statement.target]
        else:
            continue
        call = statement.value
        if (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Name)
            and call.func.id == "FastAPI"
            and any(isinstance(target, ast.Name) and target.id == "app" for target in targets)
        ):
            calls.append(call)
    values = (
        [argument.value for argument in calls[0].keywords if argument.arg == "version"]
        if len(calls) == 1
        else []
    )
    if len(values) != 1:
        raise ValueError(f"{FASTAPI_PATH}: expected exactly one FastAPI version declaration")
    node = values[0]
    if not isinstance(node, ast.Constant) or not isinstance(node.value, str):
        raise ValueError(f"{FASTAPI_PATH}: FastAPI version must be a string literal")
    if node.end_lineno is None or node.end_col_offset is None:
        raise ValueError(f"{FASTAPI_PATH}: FastAPI version is missing its source span")

    # AST columns count UTF-8 bytes. Convert to string offsets after locating
    # both ends, keeping CRLFs and any non-ASCII text in the source.
    source = document.encode("utf-8")
    lines = source.splitlines(keepends=True)
    start_byte = sum(map(len, lines[: node.lineno - 1])) + node.col_offset
    end_byte = sum(map(len, lines[: node.end_lineno - 1])) + node.end_col_offset
    start = len(source[:start_byte].decode("utf-8"))
    end = len(source[:end_byte].decode("utf-8"))
    literal = document[start:end]
    tokens = tokenize.generate_tokens(io.StringIO(literal).readline)
    if sum(token.type == tokenize.STRING for token in tokens) != 1:
        raise ValueError(f"{FASTAPI_PATH}: FastAPI version must be a single string literal")
    quoted = literal.lstrip("rRuU")
    quote_length = 3 if quoted.startswith(("'''", '"""')) else 1
    prefix_length = len(literal) - len(quoted) + quote_length
    return Declaration("FastAPI version", node.value, start + prefix_length, end - quote_length)


def find_declarations(filename: str, document: str) -> list[Declaration]:
    """Locate each version value and its editable source span."""
    if filename == FASTAPI_PATH:
        return [fastapi_declaration(document)]

    declarations = []
    for field, pattern in DECLARATIONS[filename].items():
        matches = list(re.finditer(pattern, document, re.MULTILINE))
        if len(matches) != 1:
            raise ValueError(f"{filename}: expected exactly one {field} declaration")
        match = matches[0]
        start, end = match.span("value")
        declarations.append(Declaration(field, match["value"], start, end))
    return declarations


def check_versions(root: Path) -> bool:
    """Report each declaration that differs from VERSION."""
    version = read_version(root)
    numeric = numeric_version(version)
    valid = True
    for filename in VERSION_FILES:
        try:
            document = (root / filename).read_text(encoding="utf-8")
            declarations = find_declarations(filename, document)
        except (OSError, ValueError) as error:
            print(error, file=sys.stderr)
            valid = False
            continue
        for declaration in declarations:
            expected = numeric if declaration.field == "CFBundleShortVersionString" else version
            if declaration.value != expected:
                print(
                    f"{filename}: {declaration.field} is {declaration.value!r}; expected {expected!r}",
                    file=sys.stderr,
                )
                valid = False
    return valid


def stage_contents(path: Path, contents: str, mode: int, temporary: set[Path]) -> Path:
    """Write a temporary file beside its destination with the destination's mode."""
    with NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        newline="",
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
        delete=False,
    ) as stream:
        staged = Path(stream.name)
        temporary.add(staged)
        stream.write(contents)
    staged.chmod(mode)
    return staged


def replace_contents(updates: dict[Path, tuple[str, str]]) -> None:
    """Stage replacements and backups, then restore committed files on write failure."""
    temporary: set[Path] = set()
    staged: dict[Path, tuple[Path, Path]] = {}
    attempted: list[Path] = []
    updated_all = False
    try:
        for path, (original, updated) in updates.items():
            mode = stat.S_IMODE(path.stat().st_mode)
            staged[path] = (
                stage_contents(path, updated, mode, temporary),
                stage_contents(path, original, mode, temporary),
            )

        try:
            for path, (replacement, _) in staged.items():
                attempted.append(path)
                os.replace(replacement, path)
        except (OSError, KeyboardInterrupt) as error:
            rollback_errors = []
            for path in reversed(attempted):
                replacement, backup = staged[path]
                try:
                    # A completed rename consumes the staged replacement.
                    if replacement.exists():
                        continue
                    os.replace(backup, path)
                except OSError as rollback_error:
                    temporary.remove(backup)
                    rollback_errors.append(f"{path}: {rollback_error} (backup kept at {backup})")
            if rollback_errors:
                raise OSError(f"{error}\nRollback failed:\n" + "\n".join(rollback_errors)) from error
            raise
        updated_all = True
    finally:
        cleanup_errors = []
        for path in temporary:
            try:
                try:
                    path.unlink(missing_ok=True)
                except PermissionError:
                    if os.name != "nt":
                        raise
                    path.chmod(stat.S_IWRITE)
                    path.unlink(missing_ok=True)
            except OSError as cleanup_error:
                cleanup_errors.append(f"{path}: {cleanup_error}")
        if cleanup_errors:
            message = (
                "Version updated with leftover temporary files"
                if updated_all
                else "Temporary files remain after the failed version update"
            )
            print(f"{message}:\n" + "\n".join(cleanup_errors), file=sys.stderr)


def set_version(root: Path, version: str) -> None:
    """Replace version values while preserving the surrounding file contents."""
    numeric = numeric_version(version)
    updates: dict[Path, tuple[str, str]] = {}
    for filename in VERSION_FILES:
        path = root / filename
        with path.open(encoding="utf-8", newline="") as stream:
            original = stream.read()
        document = original
        declarations = find_declarations(filename, document)
        for declaration in sorted(declarations, key=lambda item: item.start, reverse=True):
            replacement = numeric if declaration.field == "CFBundleShortVersionString" else version
            document = document[: declaration.start] + replacement + document[declaration.end :]
        if document != original:
            updates[path] = (original, document)

    version_path = root / "VERSION"
    with version_path.open(encoding="utf-8", newline="") as stream:
        original_version = stream.read()
    _, ending, _ = original_version.partition("\r\n" if "\r\n" in original_version else "\n")
    if version + ending != original_version:
        updates[version_path] = (original_version, version + ending)

    replace_contents(updates)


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
    commands.add_parser(
        "branch-check", help="verify a release or hotfix branch against VERSION"
    ).add_argument("branch")
    args = parser.parse_args(argv)

    try:
        if args.command == "check":
            return 0 if check_versions(root) else 1
        if args.command == "set":
            set_version(root, args.version)
        elif args.command == "branch-check":
            match = RELEASE_BRANCH.fullmatch(args.branch)
            if match is None:
                print(f"No version check applies to branch {args.branch!r}.")
                return 0
            expected = match["version"]
            actual = read_version(root)
            if actual != expected:
                raise ValueError(
                    f"VERSION is {actual!r}, but branch {args.branch!r} requires {expected!r}. "
                    f"Run `python scripts/version.py set {expected}`."
                )
        else:
            expected = f"v{read_version(root)}"
            if args.tag != expected:
                raise ValueError(f"tag {args.tag!r} does not match {expected!r}")
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
