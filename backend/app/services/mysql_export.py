"""Create downloadable MySQL exports on the API host."""

import csv
import json
import os
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from app.database.session import SqlSession


class SchemaSelection(BaseModel):
    schema_name: str = Field(min_length=1, max_length=64)
    objects: list[str] = Field(min_length=1, max_length=5000)


class ExportRequest(SchemaSelection):
    additional_schemas: list[SchemaSelection] = Field(default_factory=list, max_length=256)
    format: Literal["sql", "project", "csv", "json"]
    mode: Literal["both", "structure", "data"] = "both"
    routines: bool = False
    events: bool = False
    triggers: bool = True
    transaction: bool = True
    create_schema: bool = False
    delimiter: Literal[",", ";", "\t"] = ","
    encoding: Literal["utf-8", "utf-8-sig", "utf-16"] = "utf-8"
    columns: list[str] = Field(default_factory=list, max_length=4096)


class ExportError(ValueError):
    pass


def _identifier(name: str) -> str:
    if not name or len(name) > 64 or "\0" in name:
        raise ExportError("Invalid database object name.")
    return "`" + name.replace("`", "``") + "`"


def _dump(session: SqlSession, spec: ExportRequest, schema: str, objects: list[str], target: Path, schema_objects: bool) -> None:
    exe = shutil.which("mysqldump")
    if not exe:
        raise ExportError("Install the MySQL mysqldump client on the API host to export SQL.")
    p = session.profile
    args = [exe, "--no-defaults", "--protocol=TCP", f"--host={p.host}", f"--port={p.port}",
            f"--user={p.username}", "--no-tablespaces", "--hex-blob", "--set-gtid-purged=OFF"]
    if p.tls:
        args.append("--ssl-mode=VERIFY_IDENTITY")
        if p.tls.caFile:
            args.append("--ssl-ca=" + p.tls.caFile)
    if p.parameters.get("charset"):
        args.append("--default-character-set=" + p.parameters["charset"])
    if spec.transaction:
        args.append("--single-transaction")
    if spec.mode == "structure":
        args.append("--no-data")
    if spec.mode == "data":
        args.append("--no-create-info")
    if spec.routines and schema_objects:
        args.append("--routines")
    if spec.events and schema_objects:
        args.append("--events")
    if not spec.triggers:
        args.append("--skip-triggers")
    with target.open("ab") as file:
        name = _identifier(schema)
        if spec.create_schema:
            file.write(f"CREATE DATABASE IF NOT EXISTS {name};\n".encode())
        if spec.create_schema or spec.additional_schemas:
            file.write(f"USE {name};\n".encode())
        try:
            file.flush()
            subprocess.run([*args, "--", schema, *objects], stdout=file, stderr=subprocess.DEVNULL,
                           env={**os.environ, "MYSQL_PWD": session.password}, check=True, timeout=600)
        except subprocess.CalledProcessError as error:
            raise ExportError("mysqldump failed. Check client compatibility and the account's dump privileges.") from error
        except subprocess.TimeoutExpired as error:
            raise ExportError("The SQL export exceeded ten minutes.") from error


def _data_file(session: SqlSession, spec: ExportRequest, target: Path) -> None:
    if len(spec.objects) != 1:
        raise ExportError("Select one table for CSV or JSON.")
    projection = ", ".join(_identifier(col) for col in spec.columns) or "*"
    table = _identifier(spec.schema_name) + "." + _identifier(spec.objects[0])
    with session.connection.cursor() as cursor, target.open("w", encoding=spec.encoding, newline="") as file:
        cursor.execute(f"SELECT {projection} FROM {table}")
        names = [col[0] for col in cursor.description]
        writer = csv.writer(file, delimiter=spec.delimiter)
        if spec.format == "csv":
            writer.writerow(names)
        else:
            file.write("[")
        first = True
        while batch := cursor.fetchmany(256):
            for row in batch:
                values = [v.hex() if isinstance(v, bytes) else v for v in row]
                if spec.format == "csv":
                    writer.writerow(values)
                else:
                    if not first:
                        file.write(",\n")
                    json.dump(dict(zip(names, values)), file, ensure_ascii=False, default=str)
                    first = False
        if spec.format == "json":
            file.write("]\n")


def create_export(session: SqlSession, spec: ExportRequest, directory: Path) -> Path:
    if session.plugin.id != "mysql":
        raise ExportError("This connector does not provide MySQL exports.")
    selections = [spec, *spec.additional_schemas]
    if len({s.schema_name for s in selections}) != len(selections):
        raise ExportError("Select each schema once.")
    if sum(len(s.objects) for s in selections) > 5000:
        raise ExportError("Select up to 5,000 objects per export.")
    for selection in selections:
        for name in [selection.schema_name, *selection.objects]:
            _identifier(name)
    extension = "zip" if spec.format == "project" else spec.format
    target = directory / f"export.{extension}"
    if spec.format == "project":
        with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
            for schema_index, selection in enumerate(selections, 1):
                for index, name in enumerate(selection.objects):
                    with tempfile.TemporaryDirectory(dir=directory) as work:
                        part = Path(work) / "table.sql"
                        _dump(session, spec, selection.schema_name, [name], part, index == 0)
                        safe_name = "".join(c if c.isalnum() or c in "_-" else "_" for c in name)
                        folder = f"schema-{schema_index}/" if spec.additional_schemas else ""
                        archive.write(part, f"{folder}{index + 1:04d}-{safe_name}.sql")
    elif spec.format == "sql":
        for selection in selections:
            _dump(session, spec, selection.schema_name, selection.objects, target, True)
    else:
        if spec.additional_schemas:
            raise ExportError("Select one table for CSV or JSON.")
        _data_file(session, spec, target)
    return target
