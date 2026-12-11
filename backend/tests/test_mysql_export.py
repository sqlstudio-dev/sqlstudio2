import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import MagicMock, patch

from app.services.mysql_export import ExportError, ExportRequest, SchemaSelection, create_export


class DumpTests(unittest.TestCase):
    def test_project_members_are_safe_and_respect_dump_options(self) -> None:
        session = MagicMock()
        session.plugin.id = "mysql"
        session.profile.tls = None
        session.profile.parameters = {}
        session.password = "sample"
        spec = ExportRequest(schema_name="shop", objects=["../stock", "orders"], format="project",
                             create_schema=True, routines=True, mode="structure")
        with tempfile.TemporaryDirectory() as work, patch("app.services.mysql_export.shutil.which", return_value="mysqldump"), \
                patch("app.services.mysql_export.subprocess.run") as run:
            path = create_export(session, spec, Path(work))
            with zipfile.ZipFile(path) as archive:
                self.assertEqual(archive.namelist(), ["0001-___stock.sql", "0002-orders.sql"])
                self.assertIn(b"USE `shop`", archive.read("0002-orders.sql"))
            first, second = [call.args[0] for call in run.call_args_list]
            self.assertIn("--no-data", first)
            self.assertIn("--routines", first)
            self.assertNotIn("--routines", second)
            self.assertNotIn(session.password, first)
            self.assertEqual(first[-3:], ["--", "shop", "../stock"])

    def test_combined_dump_targets_each_schema_in_order(self) -> None:
        session = MagicMock()
        session.plugin.id = "mysql"
        spec = ExportRequest(schema_name="shop", objects=["orders"], format="sql",
                             additional_schemas=[SchemaSelection(schema_name="archive", objects=["orders"])])
        with tempfile.TemporaryDirectory() as work, patch("app.services.mysql_export.shutil.which", return_value="mysqldump"), \
                patch("app.services.mysql_export.subprocess.run") as run:
            path = create_export(session, spec, Path(work))
            self.assertEqual(path.read_text(encoding="utf-8").splitlines(), ["USE `shop`;", "USE `archive`;"])
            self.assertEqual([call.args[0][-2:] for call in run.call_args_list], [["shop", "orders"], ["archive", "orders"]])

    def test_missing_dump_client_reports_dependency(self) -> None:
        session = MagicMock()
        session.plugin.id = "mysql"
        with tempfile.TemporaryDirectory() as work, patch("app.services.mysql_export.shutil.which", return_value=None):
            with self.assertRaisesRegex(ExportError, "mysqldump"):
                create_export(session, ExportRequest(schema_name="db", objects=["t"], format="sql"), Path(work))
