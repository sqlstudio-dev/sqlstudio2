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

"""Offline model files: format, atomic writes, the library (recents, conflicts, recovery) and the API."""

import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.models import create_models_router
from app.modeling import model_file
from app.modeling.model_file import ModelFileError, new_document, read_model, validate_document, write_model
from app.modeling.model_library import ModelLibrary, file_name
from app.plugins.loader import load_plugins


class Folder(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.library = ModelLibrary(self.root / "state" / "modeling.json", self.root / "models")

    def document(self, name="Shop"):
        return new_document(name, "mysql", "mysql-8.4", "shop", description="Orders", author="Ann")


class FormatTests(Folder):
    def test_new_models_are_valid_and_carry_no_connection_details(self):
        document = self.document()
        self.assertEqual((document["format"], document["version"]), ("endless.sqlmodel", 1))
        self.assertEqual([schema["name"] for schema in document["schemas"]], ["shop"])
        self.assertEqual(len(document["diagrams"]), 1)
        self.assertNotRegex(json.dumps(document).lower(), "password|host|username")

    def test_invalid_corrupt_and_newer_files_are_refused_with_a_reason(self):
        document = self.document()
        cases = [({**document, "format": "other"}, "invalid"), ({**document, "version": 2}, "unsupported"), ({**document, "version": "x"}, "corrupt"),
                 ({**document, "schemas": []}, "invalid"), ({**document, "extra": 1}, "invalid")]
        twice = copy.deepcopy(document)
        twice["diagrams"][0]["id"] = twice["schemas"][0]["id"]
        cases.append((twice, "invalid"))
        for data, reason in cases:
            with self.subTest(reason=reason), self.assertRaises(ModelFileError) as caught:
                validate_document(data)
            self.assertEqual(caught.exception.reason, reason)
        broken = self.root / "broken.sqlmodel"
        broken.write_text("{ not json", encoding="utf-8")
        with self.assertRaises(ModelFileError) as caught:
            read_model(broken)
        self.assertEqual(caught.exception.reason, "corrupt")
        for path in ("relative.sqlmodel", str(self.root / "model.json")):
            with self.assertRaises(ModelFileError) as caught:
                read_model(path)
            self.assertEqual(caught.exception.reason, "path")

    def test_writes_are_atomic(self):
        target = self.root / "shop.sqlmodel"
        write_model(target, self.document("First"))
        with patch.object(model_file.os, "replace", side_effect=OSError("disk full")), self.assertRaises(OSError):
            write_model(target, self.document("Second"))
        self.assertEqual(read_model(target)["model"]["name"], "First")
        self.assertEqual([path.name for path in self.root.iterdir()], ["shop.sqlmodel"])

    def test_file_names_are_safe(self):
        self.assertEqual(file_name('a/b:c*"d"'), "a_b_c__d_.sqlmodel")
        self.assertEqual(file_name(" .. "), "model.sqlmodel")


class LibraryTests(Folder):
    def test_create_open_and_recents(self):
        path, document = self.library.create(self.document())
        self.assertEqual(path, (self.root / "models" / "Shop.sqlmodel").resolve())
        with self.assertRaises(ModelFileError) as caught:
            self.library.create(self.document())
        self.assertEqual(caught.exception.reason, "exists")
        other, _ = self.library.create(self.document("Other"))
        self.library.open(str(path))
        self.assertEqual([card["name"] for card in self.library.recents()], ["Shop", "Other"])
        card = self.library.recents()[0]
        self.assertEqual((card["engine"], card["engineVersion"], card["schemaCount"], card["tableCount"], card["diagramCount"]),
                         ("mysql", "mysql-8.4", 1, 0, 1))
        other.unlink()
        missing = [card for card in self.library.recents() if card["name"] == "Other"][0]
        self.assertEqual(missing["error"]["reason"], "missing")
        self.library.remove_recent(str(path))
        self.assertTrue(path.exists())
        self.assertEqual([card["name"] for card in self.library.files()], ["Shop"])

    def test_save_detects_concurrent_saves(self):
        path, document = self.library.create(self.document())
        mine, theirs = copy.deepcopy(document), copy.deepcopy(document)
        theirs["model"]["description"] = "theirs"
        saved = self.library.save(str(path), theirs, base_revision=0)
        self.assertEqual(saved["model"]["revision"], 1)
        mine["model"]["description"] = "mine"
        with self.assertRaises(ModelFileError) as caught:
            self.library.save(str(path), mine, base_revision=0)
        self.assertEqual(caught.exception.reason, "conflict")
        self.assertEqual(read_model(path)["model"]["description"], "theirs")
        copy_path = path.with_name("Mine.sqlmodel")
        with self.assertRaises(ModelFileError):
            self.library.save_as(str(path), mine, overwrite=False)
        target, _ = self.library.save_as(str(copy_path), mine, overwrite=False)
        self.assertEqual(read_model(target)["model"]["description"], "mine")

    def test_rename_duplicate_import_and_delete(self):
        path, document = self.library.create(self.document())
        renamed, _ = self.library.rename(str(path), "Store", rename_file=True)
        self.assertEqual((renamed.name, path.exists()), ("Store.sqlmodel", False))
        duplicate, copy_document = self.library.duplicate(str(renamed))
        self.assertEqual((duplicate.name, copy_document["model"]["name"]), ("Store copy.sqlmodel", "Store copy"))
        self.assertNotEqual(copy_document["model"]["id"], document["model"]["id"])
        self.assertEqual(self.library.duplicate(str(renamed))[0].name, "Store copy 2.sqlmodel")
        imported, imported_document = self.library.import_document(read_model(renamed))
        self.assertEqual(imported.name, "Store (2).sqlmodel")
        self.assertNotEqual(imported_document["model"]["id"], document["model"]["id"])
        self.library.write_recovery(read_model(renamed))
        self.library.delete(str(renamed))
        self.assertFalse(renamed.exists())
        self.assertNotIn(str(renamed), [card["path"] for card in self.library.recents()])
        self.assertFalse(any(self.library.recovery_dir.iterdir()))

    def test_recovery_is_offered_when_newer_than_the_file_and_cleared_by_saving(self):
        path, document = self.library.create(self.document())
        edited = copy.deepcopy(document)
        edited["model"]["description"] = "unsaved"
        with patch("app.modeling.model_library.now", return_value="2999-01-01T00:00:00+00:00"):
            self.library.write_recovery(edited)
        _, _, recovery = self.library.open(str(path))
        self.assertEqual(recovery["document"]["model"]["description"], "unsaved")
        self.library.save(str(path), recovery["document"], base_revision=0)
        self.assertIsNone(self.library.open(str(path))[2])

    def test_reveal_uses_an_argument_list(self):
        path, _ = self.library.create(self.document())
        with patch("app.modeling.model_library.subprocess.run") as run, patch("app.modeling.model_library.sys.platform", "win32"):
            self.library.reveal(str(path))
        self.assertEqual(run.call_args.args[0], ["explorer", f"/select,{path}"])
        self.assertFalse(run.call_args.kwargs.get("shell", False))


class ApiTests(Folder):
    def setUp(self):
        super().setUp()
        app = FastAPI()
        app.include_router(create_models_router(self.library, load_plugins()))
        self.client = TestClient(app)

    def create(self, **overrides):
        body = {"name": "Shop", "engine": "mysql", "engineVersion": "mysql-8.4", "defaultSchema": "shop", **overrides}
        return self.client.post("/api/models", json=body)

    def test_engines_come_from_plugins_and_models_need_no_connection(self):
        home = self.client.get("/api/models").json()
        self.assertEqual({engine["id"] for engine in home["engines"]}, {"mysql", "mariadb", "sqlserver"})
        self.assertEqual(home["recents"], [])
        created = self.create()
        self.assertEqual(created.status_code, 201)
        self.assertEqual(created.json()["summary"]["name"], "Shop")
        self.assertEqual(self.create().status_code, 409)
        self.assertEqual(self.create(engine="postgresql", name="Pg").status_code, 400)
        self.assertEqual(self.create(engineVersion="9.9", name="V").status_code, 400)

    def test_open_save_and_errors(self):
        created = self.create().json()
        path, document = created["path"], created["document"]
        document["model"]["description"] = "edited"
        saved = self.client.post("/api/models/save", json={"path": path, "document": document, "baseRevision": 0}).json()
        self.assertEqual(saved["document"]["model"]["revision"], 1)
        stale = self.client.post("/api/models/save", json={"path": path, "document": document, "baseRevision": 0})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(self.client.post("/api/models/open", json={"path": path}).json()["document"]["model"]["description"], "edited")
        self.assertEqual(self.client.post("/api/models/open", json={"path": str(self.root / "none.sqlmodel")}).status_code, 404)
        Path(self.root / "bad.sqlmodel").write_text("[]", encoding="utf-8")
        self.assertEqual(self.client.post("/api/models/open", json={"path": str(self.root / "bad.sqlmodel")}).status_code, 422)
        self.assertEqual(self.client.post("/api/models/import", json={"document": {"format": "x"}}).status_code, 422)
        self.assertEqual(self.client.post("/api/models/delete", json={"path": path}).json(), {"status": "deleted"})


class OfflineDesignerApiTests(ApiTests):
    def test_capabilities_and_plans_come_from_the_target_plugin_without_a_server(self):
        capabilities = self.client.post("/api/models/designer/capabilities", json={"engine": "mysql", "version": "mysql-5.7"}).json()["capabilities"]
        self.assertIn("Offline model", capabilities["warnings"][0])
        self.assertEqual({o["id"]: o["kind"] for o in capabilities["tableOptions"]}["collation"], "text")
        # Version gates still apply offline: 5.7 has display widths, 8.4 does not.
        int_type = next(t for t in capabilities["dataTypes"] if t["id"] == "int")
        self.assertEqual([p["id"] for p in int_type["parameters"]], ["width"])
        mssql = self.client.post("/api/models/designer/capabilities", json={"engine": "sqlserver", "version": "2016"}).json()["capabilities"]
        self.assertNotIn("dataCompression", [o["id"] for o in mssql["tableOptions"]])
        self.assertNotIn("json", [t["id"] for t in mssql["dataTypes"]])
        self.assertEqual(self.client.post("/api/models/designer/capabilities", json={"engine": "postgresql", "version": "16"}).status_code, 400)
        self.assertEqual(self.client.post("/api/models/designer/capabilities", json={"engine": "mysql", "version": "mysql-9.9"}).status_code, 400)
        draft = {"schema": "shop", "name": "orders", "columns": [{"id": "c1", "name": "id", "typeId": "int", "primaryKey": True}]}
        plan = self.client.post("/api/models/designer/plan", json={"engine": "mysql", "version": "mysql-8.4", "draft": draft}).json()
        self.assertEqual(plan["issues"], [])
        self.assertTrue(plan["statements"][0].startswith("CREATE TABLE `shop`.`orders`"))
        bad = {**draft, "columns": [{"id": "c1", "name": "", "typeId": "int"}]}
        issues = self.client.post("/api/models/designer/plan", json={"engine": "mysql", "version": "mysql-8.4", "draft": bad}).json()["issues"]
        self.assertEqual(issues, [{"path": "columns.c1.name", "message": "Enter a column name."}])

    def test_foreign_keys_between_model_tables_follow_the_plugin_compatibility_rules(self):
        customers = {"schema": "shop", "name": "customers", "columns": [
            {"id": "p1", "name": "id", "typeId": "int", "primaryKey": True, "attributes": {"unsigned": True}}]}

        def plan(type_id: str, unsigned: bool, references: list[dict]) -> list[dict]:
            draft = {"schema": "shop", "name": "orders", "columns": [
                {"id": "c1", "name": "id", "typeId": "int", "primaryKey": True},
                {"id": "c2", "name": "customer_id", "typeId": type_id, "attributes": {"unsigned": unsigned}}],
                "foreignKeys": [{"id": "f1", "name": "fk_orders_customers", "referencedSchema": "shop", "referencedTable": "customers",
                                 "columns": [{"columnId": "c2", "referencedColumn": "id"}]}]}
            return self.client.post("/api/models/designer/plan", json={
                "engine": "mysql", "version": "mysql-8.4", "draft": draft, "references": references}).json()["issues"]

        self.assertEqual(plan("int", True, [customers]), [])
        signed = plan("int", False, [customers])
        self.assertEqual(len(signed), 1)
        self.assertIn("sign must match", signed[0]["message"])
        self.assertTrue(any("integer type" in issue["message"] for issue in plan("varchar", False, [customers])))
        missing = {**customers, "columns": [{"id": "p1", "name": "code", "typeId": "int"}]}
        self.assertIn("has no column id", plan("int", True, [missing])[0]["message"])
        # Without the referenced table the reference cannot be checked, as before.
        self.assertFalse(any("integer type" in issue["message"] for issue in plan("varchar", False, [])))


class ModelEngineeringTests(ApiTests):
    @staticmethod
    def table(name: str, target: str | None = None, *, kind: str = "int", params: dict | None = None) -> dict:
        keys = [] if target is None else [{
            "id": "fk", "name": f"fk_{name}", "referencedSchema": "shop", "referencedTable": target,
            "columns": [{"columnId": "c1", "referencedColumn": "id"}],
        }]
        return {"id": f"table-{name}", "definition": {"schema": "shop", "name": name, "foreignKeys": keys,
                "columns": [{"id": "c1", "name": "id", "typeId": kind, "params": params or {}, "primaryKey": True}]}}

    def engineer(self, tables: list[dict], *, engine: str = "mysql", version: str = "mysql-8.4", generate: bool = True) -> dict:
        document = new_document("Engineering test", engine, version, "shop")
        document["schemas"][0]["tables"] = tables
        response = self.client.post("/api/models/engineering", json={"document": document, "generateSql": generate})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_orders_dependencies_and_defers_cyclic_and_self_references(self) -> None:
        tables = [self.table("b", "a"), self.table("a", "b"), self.table("self_ref", "self_ref"),
                  self.table("orders", "products"), self.table("products")]
        result = self.engineer(tables)
        self.assertEqual(result["issues"], [])
        script = result["script"]
        self.assertTrue(script.startswith("CREATE SCHEMA IF NOT EXISTS `shop`;"))
        self.assertLess(script.index("CREATE TABLE `shop`.`products`"), script.index("CREATE TABLE `shop`.`orders`"))
        self.assertGreater(script.index("ALTER TABLE `shop`.`a`"), script.index("CREATE TABLE `shop`.`b`"))
        self.assertGreater(script.index("ALTER TABLE `shop`.`self_ref`"), script.index("CREATE TABLE `shop`.`self_ref`"))
        self.assertEqual(script.count(" FOREIGN KEY "), 4)
        self.assertEqual(script, self.engineer(list(reversed(tables)))["script"])
        self.assertEqual(self.engineer(tables, generate=False)["script"], "")
        self.assertFalse(self.library.files())

    def test_validation_reports_broken_references_and_candidate_keys_on_the_table(self) -> None:
        parent = self.table("parent")
        parent["definition"]["columns"][0]["primaryKey"] = False
        invalid = self.table("bad_type", kind="unknown")
        result = self.engineer([self.table("orders", "parent"), self.table("missing", "unknown"), parent, invalid])
        self.assertEqual(result["script"], "")
        self.assertEqual({issue["objectId"] for issue in result["issues"]}, {"table-orders", "table-missing", "table-bad_type"})
        self.assertTrue(any("unique key" in issue["message"] for issue in result["issues"]))
        self.assertTrue(any("missing from this model" in issue["message"] for issue in result["issues"]))

    def test_imported_primary_key_order_is_used_for_ddl_and_reference_validation(self) -> None:
        parent = self.table("parent")
        child = self.table("child", "parent")
        for item in (parent, child):
            item["definition"]["columns"].append({"id": "c2", "name": "code", "typeId": "int", "primaryKey": True})
        parent["definition"]["origin"] = {"primaryKeyOrder": ["c2", "c1"]}
        child["definition"]["foreignKeys"][0]["columns"] = [
            {"columnId": "c2", "referencedColumn": "code"}, {"columnId": "c1", "referencedColumn": "id"},
        ]
        result = self.engineer([child, parent])
        self.assertEqual(result["issues"], [])
        self.assertIn("PRIMARY KEY (`code`, `id`)", result["script"])
        self.assertIn("REFERENCES `shop`.`parent` (`code`, `id`)", result["script"])

    def test_sqlserver_checks_lengths_and_serializes_ddl_in_batches(self) -> None:
        parent = self.table("parent", kind="nvarchar", params={"length": 30})
        child = self.table("child", "parent", kind="nvarchar", params={"length": 30})
        tables = [child, parent]
        result = self.engineer(tables, engine="sqlserver", version="2022")
        self.assertEqual(result["issues"], [])
        script = result["script"]
        self.assertIn("IF SCHEMA_ID(N'shop') IS NULL EXEC(N'CREATE SCHEMA [shop];');\nGO", script)
        self.assertLess(script.index("CREATE TABLE [shop].[parent]"), script.index("CREATE TABLE [shop].[child]"))
        parent["definition"]["columns"][0]["params"]["length"] = 20
        result = self.engineer(tables, engine="sqlserver", version="2022")
        self.assertEqual(result["script"], "")
        self.assertIn("must match", result["issues"][0]["message"])
        parent["definition"]["columns"][0]["typeId"] = None
        result = self.engineer(tables, engine="sqlserver", version="2022")
        self.assertEqual(result["script"], "")
        self.assertTrue(any("could not be verified" in issue["message"] for issue in result["issues"]))


if __name__ == "__main__":
    unittest.main()
