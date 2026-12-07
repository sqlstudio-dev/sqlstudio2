"""Restore an uploaded SQL dump or SQL Studio dump project using the MySQL client."""

import os
import shutil
import subprocess
import zipfile
from pathlib import Path
from tempfile import TemporaryFile
from time import monotonic
from typing import BinaryIO

from app.database.session import SqlSession
from app.migration.jobs import JobControl


MAX_UPLOAD = 256 * 1024 * 1024
MAX_EXPANDED = 1024 * 1024 * 1024


class RestoreError(ValueError):
    pass


def restore_dump(session: SqlSession, schema: str, upload: Path, project: bool, control: JobControl) -> int:
    if session.plugin.id != "mysql" or not schema or len(schema) > 64 or "\0" in schema:
        raise RestoreError("Select a MySQL target schema.")
    client = shutil.which("mysql")
    if client is None:
        raise RestoreError("Install the MySQL command-line client on the API host.")
    profile = session.profile
    args = [client, "--no-defaults", "--protocol=TCP", "--batch", "--binary-mode", "--local-infile=0",
            f"--host={profile.host}", f"--port={profile.port}", f"--user={profile.username}", f"--database={schema}"]
    if profile.tls:
        args.append("--ssl-mode=VERIFY_IDENTITY")
        if profile.tls.caFile:
            args.append("--ssl-ca=" + profile.tls.caFile)
    if profile.parameters.get("charset"):
        args.append("--default-character-set=" + profile.parameters["charset"])

    def run(file: BinaryIO, index: int) -> None:
        control.check_cancelled()
        with subprocess.Popen(args, stdin=file, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              env={**os.environ, "MYSQL_PWD": session.password}) as process:
            deadline = monotonic() + 600
            try:
                while process.poll() is None and monotonic() < deadline:
                    control.check_cancelled()
                    try:
                        process.wait(timeout=0.25)
                    except subprocess.TimeoutExpired:
                        continue
                if process.returncode != 0:
                    raise RestoreError(f"Restore stopped in file {index}. Inspect the target before retrying.")
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()

    if not project:
        control.progress(0, 1, "Executing SQL dump")
        with upload.open("rb") as file:
            run(file, 1)
        control.progress(1, 1)
        return 1
    try:
        with zipfile.ZipFile(upload) as archive:
            files = [entry for entry in archive.infolist() if not entry.is_dir()]
            if not files or len(files) > 5000 or any(not f.filename.lower().endswith(".sql") for f in files):
                raise RestoreError("Select a project ZIP containing up to 5,000 SQL files.")
            if sum(f.file_size for f in files) > MAX_EXPANDED or any(f.flag_bits & 1 for f in files):
                raise RestoreError("Projects must be unencrypted and at most 1 GiB uncompressed.")
            if archive.testzip() is not None:
                raise RestoreError("The dump project failed its integrity check.")
            for index, entry in enumerate(files, 1):
                control.progress(index - 1, len(files), entry.filename)
                control.check_cancelled()
                with archive.open(entry) as source, TemporaryFile(dir=upload.parent) as part:
                    shutil.copyfileobj(source, part)
                    part.seek(0)
                    run(part, index)
            control.progress(len(files), len(files))
            return len(files)
    except (zipfile.BadZipFile, NotImplementedError) as error:
        raise RestoreError("The file is not a supported SQL dump project ZIP.") from error
