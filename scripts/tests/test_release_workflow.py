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

import hashlib
import os
import shutil
import subprocess
import unittest
from itertools import takewhile
from pathlib import Path
from tempfile import TemporaryDirectory
from textwrap import dedent

WORKFLOW = Path(__file__).resolve().parents[2] / ".github/workflows/release.yml"

# Simulate an annotated tag and a draft that may change between list and lookup.
MOCK_GH = """\
#!/bin/bash
printf '%s\\n' "$*" >> "$GH_CALLS"
case "$1/$2" in
    api/repos/owner/repo/releases)
        if [[ "$MOCK_RELEASE" == none ]]; then
            printf '[[]]\\n'
        else
            printf '[[{"id":42,"tag_name":"%s","draft":true}]]\\n' "$RELEASE_TAG"
        fi
        ;;
    api/repos/owner/repo/releases/42)
        if [[ "$3" == --method ]]; then
            [[ "$4" == PATCH && "$5" == --field && "$7" == --silent ]] || exit 99
            printf '%s\\n' "$6" > "$MOCK_PRERELEASE_FILE"
        else
            prerelease=$(< "$MOCK_PRERELEASE_FILE")
            printf '{"id":42,"tag_name":"%s","draft":%s,"prerelease":%s}\\n' \\
                "$RELEASE_TAG" "$MOCK_RELEASE" "${prerelease#prerelease=}"
        fi
        ;;
    "api/repos/owner/repo/git/ref/tags/$RELEASE_TAG")
        printf '{"type":"tag","sha":"tag-object"}\\n'
        ;;
    api/repos/owner/repo/git/tags/tag-object)
        printf '{"type":"commit","sha":"%s"}\\n' "$MOCK_TAG_COMMIT"
        ;;
    release/create|release/upload) ;;
    *) exit 99 ;;
esac
"""


@unittest.skipUnless(
    os.name == "posix" and all(shutil.which(tool) for tool in ("bash", "jq", "sha256sum")),
    "publish workflow tests require bash, jq, and sha256sum",
)
class PublishWorkflowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.calls = self.root / "gh-calls"
        workflow = WORKFLOW.read_text(encoding="utf-8")
        step = workflow.split("      - name: Create or update the draft release\n", 1)[1]
        run = step.split("        run: |\n", 1)[1]
        run_lines = takewhile(lambda line: not line or line.startswith("          "), run.splitlines())
        self.publish = dedent("\n".join(run_lines))
        gh = self.root / "gh"
        gh.write_text(MOCK_GH, encoding="utf-8")
        gh.chmod(0o755)
        with (self.root / "SHA256SUMS").open("w", encoding="utf-8") as checksums:
            for name in (
                "SQLStudio2-test-windows-x64-preview.zip",
                "SQLStudio2-test-linux-x64-preview.tar.gz",
                "SQLStudio2-test-macos-arm64-preview.tar.gz",
            ):
                contents = name.encode("ascii")
                (self.root / name).write_bytes(contents)
                checksums.write(f"{hashlib.sha256(contents).hexdigest()}  {name}\n")

    def run_publish(
        self,
        version: str,
        *,
        release: str = "none",
        tag_commit: str = "release-commit",
        prerelease: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        self.calls.write_text("", encoding="utf-8")
        prerelease_file = self.root / "prerelease"
        prerelease_file.write_text(f"prerelease={str(prerelease).lower()}\n", encoding="utf-8")
        env = os.environ | {
            "PATH": os.pathsep.join((str(self.root), os.environ["PATH"])),
            "GITHUB_REPOSITORY": "owner/repo",
            "GH_CALLS": str(self.calls),
            "MOCK_RELEASE": release,
            "MOCK_PRERELEASE_FILE": str(prerelease_file),
            "MOCK_TAG_COMMIT": tag_commit,
            "RELEASE_SHA": "release-commit",
            "RELEASE_TAG": f"v{version}",
            "RELEASE_VERSION": version,
        }
        return subprocess.run(
            ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", self.publish],
            cwd=self.root,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )

    def test_create_marks_prereleases_and_ignores_build_metadata(self) -> None:
        for version, prerelease in (
            ("1.1.0", False),
            ("1.1.0+build-with-hyphen", False),
            ("1.1.0-rc.1", True),
            ("1.1.0-rc.1+build-with-hyphen", True),
        ):
            with self.subTest(version=version):
                result = self.run_publish(version)
                self.assertEqual(result.returncode, 0, result.stderr)
                calls = self.calls.read_text(encoding="utf-8").splitlines()
                self.assertEqual(calls[-2], "api repos/owner/repo/git/tags/tag-object --jq .object")
                command = calls[-1].split()
                self.assertEqual(command[:3], ["release", "create", f"v{version}"])
                self.assertEqual("--prerelease" in command, prerelease)
                self.assertIn("--verify-tag", command)
                self.assertNotIn("--target", command)

    def test_moved_tag_prevents_creation_and_replacement(self) -> None:
        for release in ("none", "true"):
            with self.subTest(release=release):
                result = self.run_publish("1.1.0", release=release, tag_commit="moved-commit")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Tag v1.1.0 does not point to release-commit", result.stderr)
                self.assertNotIn("\nrelease ", self.calls.read_text(encoding="utf-8"))

    def test_retry_rechecks_draft_by_id(self) -> None:
        result = self.run_publish("1.1.0", release="false", prerelease=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Release 42 is no longer a draft", result.stderr)
        self.assertEqual(
            self.calls.read_text(encoding="utf-8").splitlines(),
            [
                "api repos/owner/repo/releases --paginate --slurp",
                "api repos/owner/repo/git/ref/tags/v1.1.0 --jq .object",
                "api repos/owner/repo/git/tags/tag-object --jq .object",
                "api repos/owner/repo/releases/42",
            ],
        )

        result = self.run_publish("1.1.0", release="true")
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.calls.read_text(encoding="utf-8").splitlines()
        self.assertEqual(
            calls[1:4],
            [
                "api repos/owner/repo/git/ref/tags/v1.1.0 --jq .object",
                "api repos/owner/repo/git/tags/tag-object --jq .object",
                "api repos/owner/repo/releases/42",
            ],
        )
        self.assertTrue(calls[4].startswith("release upload v1.1.0 "))
        self.assertIn("--clobber", calls[4].split())

    def test_retry_repairs_prerelease_flag_before_final_draft_check(self) -> None:
        for version, before in (("1.1.0-rc.1", False), ("1.1.0+build-with-hyphen", True)):
            with self.subTest(version=version):
                result = self.run_publish(version, release="true", prerelease=before)
                self.assertEqual(result.returncode, 0, result.stderr)
                calls = self.calls.read_text(encoding="utf-8").splitlines()
                flag = str(not before).lower()
                self.assertEqual(
                    calls[3:6],
                    [
                        "api repos/owner/repo/releases/42",
                        "api repos/owner/repo/releases/42 --method PATCH "
                        f"--field prerelease={flag} --silent",
                        "api repos/owner/repo/releases/42",
                    ],
                )
                self.assertTrue(calls[6].startswith(f"release upload v{version} "))


if __name__ == "__main__":
    unittest.main()
