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
import re
import shutil
import subprocess
import unittest
from itertools import takewhile
from pathlib import Path
from tempfile import TemporaryDirectory
from textwrap import dedent

from scripts import version

WORKFLOW = version.ROOT / ".github/workflows/release.yml"


def step_script(name: str) -> str:
    workflow = WORKFLOW.read_text(encoding="utf-8")
    step = workflow.split(f"      - name: {name}\n", 1)[1]
    run = step.split("        run: |\n", 1)[1]
    run_lines = takewhile(lambda line: not line or line.startswith("          "), run.splitlines())
    return dedent("\n".join(run_lines))


@unittest.skipUnless(
    os.name == "posix" and all(shutil.which(tool) for tool in ("bash", "git")),
    "prepare workflow tests require bash and git",
)
class PrepareWorkflowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.env = os.environ | {
            "GIT_DIR": str(self.root / "git"),
            "GIT_AUTHOR_NAME": "Workflow Test",
            "GIT_AUTHOR_EMAIL": "test@example.invalid",
            "GIT_COMMITTER_NAME": "Workflow Test",
            "GIT_COMMITTER_EMAIL": "test@example.invalid",
            "GITHUB_OUTPUT": str(self.root / "outputs"),
        }
        self.git("init", "--bare", "--quiet")
        tree = self.git("mktree")
        self.sha = self.git("commit-tree", tree, "-m", "Build revision")
        self.descendant = self.git("commit-tree", tree, "-p", self.sha, "-m", "Later release")
        other = self.git("commit-tree", tree, "-m", "Unrelated revision")
        self.git("update-ref", "--no-deref", "HEAD", self.sha)
        self.git("update-ref", "refs/remotes/origin/main", other)
        self.git("update-ref", "refs/remotes/origin/develop", self.descendant)
        for filename in ("VERSION", "scripts/version.py", *version.VERSION_FILES):
            destination = self.root / filename
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(version.ROOT / filename, destination)
        self.version = "1.1.0"
        version.set_version(self.root, self.version)
        self.prepare = step_script("Validate release version")

    def git(self, *args: str) -> str:
        return subprocess.run(
            ["git", *args],
            cwd=self.root,
            env=self.env,
            input="",
            capture_output=True,
            encoding="utf-8",
            timeout=10,
            check=True,
        ).stdout.strip()

    def run_prepare(
        self, event: str, ref_type: str, ref_name: str
    ) -> subprocess.CompletedProcess[str]:
        (self.root / "outputs").unlink(missing_ok=True)
        return subprocess.run(
            ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", self.prepare],
            cwd=self.root,
            env=self.env | {
                "GITHUB_EVENT_NAME": event,
                "GITHUB_REF_TYPE": ref_type,
                "GITHUB_REF_NAME": ref_name,
                "RELEASE_TAG": ref_name,
            },
            capture_output=True,
            encoding="utf-8",
            timeout=10,
        )

    def assert_build_kind(self, result: subprocess.CompletedProcess[str], kind: str) -> None:
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            (self.root / "outputs").read_text(encoding="utf-8").splitlines(),
            [f"version={self.version}", f"sha={self.sha}", f"build-kind={kind}"],
        )

    def test_branch_pushes_and_manual_runs_produce_test_builds(self) -> None:
        for event, ref in (
            ("push", "develop"),
            ("push", f"release/{self.version}"),
            ("push", f"hotfix/{self.version}"),
            ("workflow_dispatch", "main"),
        ):
            with self.subTest(event=event, ref=ref):
                self.assert_build_kind(self.run_prepare(event, "branch", ref), "test")

    def test_branch_version_mismatch_prevents_test_build(self) -> None:
        result = self.run_prepare("push", "branch", "release/1.2.0")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("python scripts/version.py set 1.2.0", result.stderr)
        self.assertFalse((self.root / "outputs").exists())

    def test_tag_on_main_or_support_history_produces_release_build(self) -> None:
        tag = f"v{self.version}"
        support = "refs/remotes/origin/support/1.x"
        self.git("update-ref", support, self.descendant)
        self.assert_build_kind(self.run_prepare("push", "tag", tag), "release")

        self.git("update-ref", "-d", support)
        self.git("update-ref", "refs/remotes/origin/main", self.descendant)
        self.assert_build_kind(self.run_prepare("push", "tag", tag), "release")
        self.assert_build_kind(self.run_prepare("workflow_dispatch", "tag", tag), "test")

    def test_tag_on_develop_history_is_rejected(self) -> None:
        result = self.run_prepare("push", "tag", f"v{self.version}")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must point to a commit on origin/main or an origin/support/*", result.stderr)
        self.assertFalse((self.root / "outputs").exists())

    def test_tag_must_match_version_even_on_main(self) -> None:
        self.git("update-ref", "refs/remotes/origin/main", self.descendant)
        result = self.run_prepare("push", "tag", "vwrong-version")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"tag 'vwrong-version' does not match 'v{self.version}'", result.stderr)
        self.assertFalse((self.root / "outputs").exists())


class LockWorkflowTests(unittest.TestCase):
    def test_read_only_generation_on_each_release_platform(self) -> None:
        workflow = WORKFLOW.with_name("locks.yml").read_text(encoding="utf-8")
        self.assertIn("\npermissions:\n  contents: read\n", workflow)
        self.assertEqual(workflow.count("permissions:"), 1)
        self.assertNotIn(": write", workflow)
        self.assertIn("persist-credentials: false", workflow)
        self.assertIn("  workflow_dispatch:\n", workflow)
        self.assertIn("  pull_request:\n    paths:", workflow)
        for path in ("backend/requirements.txt", "backend/packaging/**", "scripts/package.ps1",
                     "build.ps1", ".github/workflows/locks.yml"):
            self.assertIn(path, workflow.split("permissions:")[0])
        self.assertIn("fail-fast: false", workflow)
        self.assertCountEqual(re.findall(r"- os: (\S+)\s+target: (\S+)", workflow), [
            ("windows-2025", "windows-x64"), ("ubuntu-24.04", "linux-x64"), ("macos-15", "macos-arm64"),
        ])


class DebianProfileTests(unittest.TestCase):
    debian = version.ROOT / "hosts/linux/debian"

    def test_profile_is_scoped_to_the_installed_host(self) -> None:
        conffile = (self.debian / "DEBIAN/conffiles").read_text(encoding="utf-8").strip()
        self.assertEqual(conffile, "/etc/apparmor.d/sqlstudio2")
        profile = (self.debian / conffile.lstrip("/")).read_text(encoding="utf-8")
        self.assertIn("profile sqlstudio2 /opt/sqlstudio2/endless-control flags=(unconfined)", profile)
        self.assertIn("userns,", profile)
        self.assertIn("include if exists <local/sqlstudio2>", profile)

    @unittest.skipUnless(os.name == "posix", "Debian maintainer scripts require sh")
    def test_optional_apparmor_load_and_unload(self) -> None:
        root = Path(self.enterContext(TemporaryDirectory()))
        parser = root / "apparmor_parser"
        # Record the operation and simulate a parser that rejects the profile.
        parser.write_text(dedent("""\
            #!/bin/sh
            echo "$@"
            if [ "$1" = -R ]; then
                read -r line
                echo "$line"
            fi
            exit 1
            """), encoding="utf-8")
        parser.chmod(0o755)

        def run(script: str, action: str) -> str:
            body = (self.debian / "DEBIAN" / script).read_text(encoding="utf-8")
            body = body.replace("/sys/kernel/security/apparmor", "./apparmor").replace("/etc/", "./etc/")
            return subprocess.run(
                ["/bin/sh", "-s", action], input=body, cwd=root, env={"PATH": str(root)},
                check=True, capture_output=True, encoding="utf-8", timeout=5,
            ).stdout.strip()

        shutil.copytree(self.debian / "etc", root / "etc")
        self.assertEqual(run("postinst", "configure"), "")
        (root / "apparmor").mkdir()
        self.assertEqual(run("postinst", "configure"), "-r -T -W ./etc/apparmor.d/sqlstudio2")
        self.assertEqual(run("postrm", "upgrade"), "")
        self.assertEqual(run("postrm", "remove"), "-R\nprofile sqlstudio2 { }")
        parser.rename(root / "disabled")
        self.assertEqual(run("postinst", "configure"), "")
        self.assertEqual(run("postrm", "remove"), "")
        (root / "disabled").rename(parser)
        (root / "etc/apparmor.d/sqlstudio2").unlink()
        self.assertEqual(run("postrm", "purge"), "-R\nprofile sqlstudio2 { }")


class WorkflowPolicyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.workflow = WORKFLOW.read_text(encoding="utf-8")
        self.jobs = dict(re.findall(
            r"^  ([a-z]+):\n(.*?)(?=^  [a-z]+:|\Z)", self.workflow.split("\njobs:\n")[1], re.M | re.S
        ))

    def test_only_publish_can_write(self) -> None:
        self.assertIn("\npermissions:\n  contents: read\n", self.workflow)
        self.assertEqual(self.workflow.count("permissions:"), 2)
        self.assertIn("    permissions:\n      contents: write", self.jobs["publish"])
        for action in re.findall(r"uses: (.*)", self.workflow):
            self.assertRegex(action, r"^[^@]+@[0-9a-f]{40} # v[0-9.]+$")

    def test_failed_build_cannot_archive_a_partial_stage(self) -> None:
        step = step_script("Build installer or stage files for signing")
        if not shutil.which("pwsh"):
            self.assertIn("if ($LASTEXITCODE", step.split("./build.ps1")[-1].split("tar -cf")[0])
            return

        root = Path(self.enterContext(TemporaryDirectory()))
        # A failed smoke test leaves a directory that tar can archive successfully.
        for folder in ("release", "package/macos-arm64/dmg", "package/windows-x64/SQLStudio2"):
            (root / "build" / folder).mkdir(parents=True)
        (root / "build.ps1").write_text("Write-Output 'stub ran'\nexit 17\n", encoding="utf-8")
        (root / "step.ps1").write_text(
            "$ErrorActionPreference = 'Stop'\n" + step + "\nexit $LASTEXITCODE\n", encoding="utf-8"
        )
        result = subprocess.run(
            ["pwsh", "-NoProfile", "-File", "step.ps1"],
            cwd=root, env=os.environ | {"STAGE_ONLY": "true", "RUNNER_ARCH": "ARM64"},
            capture_output=True, text=True, timeout=15,
        )
        self.assertIn("stub ran", result.stdout, result.stderr)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((root / "build/release/stage.tar").exists())

    def test_only_opted_in_nonfork_signing_job_can_use_environment_or_secrets(self) -> None:
        self.assertNotIn("pull_request", self.workflow)
        prepare = self.jobs["prepare"]
        self.assertIn("vars.RELEASE_SIGNING == 'true'", prepare)
        self.assertIn("toJSON(github.event.repository.fork) == 'false'", prepare)
        self.assertIn("github.event_name == 'push' || github.event_name == 'workflow_dispatch'", prepare)
        sign = self.jobs["sign"]
        self.assertIn("    if: needs.prepare.outputs.signing == 'true'\n    environment: release", sign)
        self.assertNotIn("ubuntu-", sign)
        self.assertIn("secrets.WINDOWS_PFX_BASE64", sign)
        self.assertIn("secrets.MACOS_P12_BASE64", sign)
        outside = self.workflow.replace(sign, "")
        self.assertNotIn("environment:", outside)
        self.assertNotIn("secrets.", outside)

    def test_only_tested_installers_reach_the_draft(self) -> None:
        build, smoke = self.jobs["build"], self.jobs["smoke"]
        self.assertIn("./build.ps1 -Target Package -AcceptWixEula", build)
        self.assertIn("needs: [prepare, build, sign]", smoke)
        self.assertIn("needs.sign.result == (needs.prepare.outputs.signing == 'true' && 'success' || 'skipped')", smoke)
        self.assertIn("actions/download-artifact@", smoke)
        for os_name in ("windows", "linux", "macos"):
            self.assertIn(f"scripts/release_acceptance_{os_name}.py", smoke)
        self.assertIn("needs: [prepare, build, smoke]", self.jobs["checksums"])
        self.assertIn("needs: [prepare, build, smoke, checksums]", self.jobs["publish"])
        for job in ("checksums", "publish"):
            self.assertIn("needs.smoke.result == 'success'", self.jobs[job])
        self.assertIn("needs.checksums.result == 'success'", self.jobs["publish"])
        self.assertIn("needs.prepare.outputs.build-kind == 'release'", self.jobs["publish"])


@unittest.skipUnless(
    os.name == "posix" and all(shutil.which(tool) for tool in ("bash", "sha256sum")),
    "checksum workflow tests require bash and sha256sum",
)
class ChecksumWorkflowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.files = [
            self.root / "installers/installer-windows-2025/SQLStudio2-1.2.3-rc.1+build-windows-x64.msi",
            self.root / "installers/installer-macos-15/SQLStudio2-1.2.3-rc.1+build-macos-arm64.dmg",
            self.root / "installers/installer-ubuntu-24.04/sqlstudio2_1.2.3~rc.1_amd64.deb",
        ]
        for path in self.files:
            path.parent.mkdir(parents=True)
            path.write_bytes(path.name.encode("ascii"))
            (path.parent / "build-info.txt").touch()
            path.with_suffix(path.suffix + ".sha256").touch()

    def generate(self) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["bash", "-eo", "pipefail", "-c", step_script("Generate SHA-256 checksums")],
            cwd=self.root, env=os.environ | {"VERSION": "1.2.3-rc.1+build"},
            capture_output=True, text=True, timeout=10,
        )

    def test_only_final_installers_and_recomputed_hashes(self) -> None:
        expected = [f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}" for p in self.files]
        result = self.generate()
        self.assertEqual(result.returncode, 0, result.stderr)
        assets = self.root / "release-assets"
        self.assertEqual({p.name for p in assets.iterdir()}, {"SHA256SUMS", *(p.name for p in self.files)})
        self.assertEqual((assets / "SHA256SUMS").read_text(encoding="utf-8").splitlines(), expected)

    def test_missing_extra_or_substituted_installer_blocks_release(self) -> None:
        duplicate = self.files[0].parent / self.files[1].name
        duplicate.touch()
        self.assertNotEqual(self.generate().returncode, 0)
        self.files[2].unlink()
        self.assertNotEqual(self.generate().returncode, 0)
        duplicate.unlink()
        self.assertNotEqual(self.generate().returncode, 0)
        self.assertFalse((self.root / "release-assets").exists())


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
        self.publish = step_script("Create or update the draft release")
        gh = self.root / "gh"
        gh.write_text(MOCK_GH, encoding="utf-8")
        gh.chmod(0o755)
        with (self.root / "SHA256SUMS").open("w", encoding="utf-8") as checksums:
            for name in (
                "SQLStudio2-test-windows-x64.msi",
                "sqlstudio2_test_amd64.deb",
                "SQLStudio2-test-macos-arm64.dmg",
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
                self.assertEqual(set(command[3:7]), {
                    "SQLStudio2-test-windows-x64.msi", "SQLStudio2-test-macos-arm64.dmg",
                    "sqlstudio2_test_amd64.deb", "SHA256SUMS",
                })

    def test_corruption_stops_publish_before_any_github_call(self) -> None:
        (self.root / "sqlstudio2_test_amd64.deb").write_bytes(b"damaged")
        self.assertNotEqual(self.run_publish("1.1.0").returncode, 0)
        self.assertEqual(self.calls.read_bytes(), b"")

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
