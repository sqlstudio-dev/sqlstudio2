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

"""Assemble and verify a release preview on the current GitHub Actions runner."""

import json
import os
import platform
import subprocess
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

from version import ROOT, read_version

WINDOWS_OUTPUT = Path("hosts/windows/bin/Release/net10.0-windows")
UNIX_OUTPUTS = {
    "linux": Path("build/linux/release/endless-control"),
    "macos": Path("hosts/macos/.build/release/endless-control-mac"),
}
HOST_TOOLS = {
    "windows": ("dotnet",),
    "macos": ("swift",),
    "linux": ("meson", "gcc"),
}


def backend_sources() -> list[Path]:
    """Select tracked backend files so local state stays out of the archive."""
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "backend"], cwd=ROOT, encoding="utf-8"
    )
    excluded = {"tests", ".venv", "venv", "__pycache__", "requirements-dev.txt"}
    return [
        path
        for path in map(Path, tracked.rstrip("\0").split("\0"))
        if path.parts and not excluded.intersection(path.parts) and path.suffix != ".pyc"
    ]


def preview_files(runner_os: str) -> dict[str, Path]:
    """Map archive entry names to the host output and the shared source files."""
    if runner_os == "windows":
        output = ROOT / WINDOWS_OUTPUT
        windows_files = (
            "WindowsHost.exe",
            "WindowsHost.dll",
            "WindowsHost.deps.json",
            "WindowsHost.runtimeconfig.json",
        )
        files = {name: output / name for name in windows_files}
        for source in output.rglob("*"):
            relative = source.relative_to(output)
            # Use the shared bundle and sources for these copied directories.
            if source.is_file() and relative.parts[0] not in {"web", "backend"}:
                files[relative.as_posix()] = source
    else:
        output = UNIX_OUTPUTS[runner_os]
        files = {output.name: ROOT / output}

    sources = set(backend_sources())
    sources.update(
        path.relative_to(ROOT) for path in (ROOT / "web/dist").rglob("*") if path.is_file()
    )
    sources.update(Path(name) for name in (
        "web/dist/index.html", "backend/app/main.py", "backend/assistant_helper.py",
        "backend/requirements.txt", "VERSION",
    ))
    sources.update(Path(name) for name in ("LICENSE", "README.md") if (ROOT / name).is_file())
    files.update((source.as_posix(), ROOT / source) for source in sources)

    missing = sorted(name for name, source in files.items() if not source.is_file())
    if missing:
        raise ValueError(f"Missing preview inputs: {', '.join(missing)}")
    return files


def archive_preview(archive: Path, files: dict[str, Path]) -> None:
    """Write the archive under one directory, then list and validate its members."""
    is_zip = archive.suffix == ".zip"
    directory = archive.name.removesuffix(".zip" if is_zip else ".tar.gz")
    members = {f"{directory}/{name}": source for name, source in files.items()}
    if is_zip:
        with ZipFile(archive, "w", compression=ZIP_DEFLATED) as bundle:
            for name, source in sorted(members.items()):
                bundle.write(source, arcname=name)
        with ZipFile(archive) as bundle:
            entries = bundle.namelist()
    else:
        with tarfile.open(archive, "w:gz", dereference=True) as bundle:
            for name, source in sorted(members.items()):
                bundle.add(source, arcname=name, recursive=False)
        with tarfile.open(archive, "r:gz") as bundle:
            entries = bundle.getnames()

    print("\n".join(entries))
    actual = set(entries)
    missing = sorted(members.keys() - actual)
    if missing:
        raise ValueError(f"Missing entries in {archive.name}: {', '.join(missing)}")
    unexpected = sorted(actual - members.keys())
    if unexpected:
        raise ValueError(f"Unexpected entries in {archive.name}: {', '.join(unexpected)}")


def main() -> None:
    """Package one native build for upload by the release workflow."""
    runner_os = os.environ["RUNNER_OS"].lower()
    arch = os.environ["RUNNER_ARCH"].lower()
    version = read_version(ROOT)
    toolchains = {"node": os.environ["WEB_NODE_VERSION"], "python": platform.python_version()}
    for tool in HOST_TOOLS[runner_os]:
        toolchains[tool] = subprocess.check_output([tool, "--version"], encoding="utf-8").strip()
    build_info = {
        "version": version,
        "commit": os.environ["RELEASE_SHA"],
        "build_kind": os.environ["BUILD_KIND"],
        "source_ref": os.environ["GITHUB_REF"],
        "workflow_run_url": (
            f'{os.environ["GITHUB_SERVER_URL"]}/{os.environ["GITHUB_REPOSITORY"]}'
            f'/actions/runs/{os.environ["GITHUB_RUN_ID"]}'
        ),
        "runner_image": os.environ["RUNNER_IMAGE"],
        "runner_image_version": os.getenv("ImageVersion"),
        "arch": arch,
        "toolchains": toolchains,
    }

    files = preview_files(runner_os)
    output = ROOT / "release-assets"
    output.mkdir(exist_ok=True)
    extension = "zip" if runner_os == "windows" else "tar.gz"
    archive = output / f"SQLStudio2-{version}-{runner_os}-{arch}-preview.{extension}"
    with TemporaryDirectory() as temp_dir:
        metadata = Path(temp_dir) / "BUILD-INFO.json"
        metadata.write_text(json.dumps(build_info, indent=2) + "\n", encoding="utf-8")
        files[metadata.name] = metadata
        archive_preview(archive, files)


if __name__ == "__main__":
    main()
