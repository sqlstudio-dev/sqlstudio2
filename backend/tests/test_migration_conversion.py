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

import tempfile
import unittest
from pathlib import Path
from dataclasses import replace
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.migrations import create_migrations_router
from app.migration import conversion, sqltext
from app.migration.conversion import Converter, Override, Request, object_key, resolve_endpoint
from app.migration.jobs import JobRunner
from app.migration.projects import ProjectStore
from app.models.responses import draft_to_json
from app.plugins.loader import load_plugins
from app.plugins.table_designer import (ColumnDraft, Computed, DefaultValue, ForeignKeyColumn, ForeignKeyDraft, IndexColumn, IndexDraft,
                                        TableDraft, TriggerDraft)

PLUGINS = load_plugins()
MYSQL = PLUGINS.for_type("mysql")
SQLSERVER = PLUGINS.for_type("sqlserver")


def endpoint(kind: str):
    if kind == "mysql":
        return resolve_endpoint(MYSQL, None, "MySQL", (8, 0, 36))
    if kind == "mariadb":
        return resolve_endpoint(MYSQL, None, "MariaDB", (10, 11, 6))
    return resolve_endpoint(SQLSERVER, None, "SQL Server", (16, 0, 4325))


def column(id_: str, name: str, type_id: str | None, **extra: Any) -> ColumnDraft:
    return ColumnDraft(id=id_, name=name, type_id=type_id, **extra)


def table(schema: str, name: str, columns: tuple[ColumnDraft, ...], **extra: Any) -> dict[str, Any]:
    return {"name": name, "definition": TableDraft(schema=schema, name=name, columns=columns, **extra), "checks": extra.pop("checks", [])} \
        if "checks" not in extra else {"name": name, "definition": TableDraft(schema=schema, name=name, columns=columns,
                                                                              **{k: v for k, v in extra.items() if k != "checks"}),
                                       "checks": extra["checks"]}


def convert(source: str, target: str, schemas: list[dict[str, Any]], schema_map: dict[str, str] | None = None,
            overrides: dict[str, Override] | None = None, existing: set[str] | None = None) -> dict[str, Any]:
    names = {schema["name"]: schema["name"] for schema in schemas}
    return Converter(Request(endpoint(source), endpoint(target), schema_map or names, schemas, existing or set(), overrides or {})).run()


def objects(result: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {f"{item['schema']}.{item['name']}": item for item in result["objects"]}


def statements(item: dict[str, Any]) -> str:
    return "\n".join(item["targetSql"])


def mysql_shop() -> list[dict[str, Any]]:
    """MySQL tables covering the type mappings, identity, defaults, keys and a cycle."""
    customers = table("shop", "customers", (
        column("c1", "id", "int", primary_key=True, not_null=True, attributes={"unsigned": True, "autoIncrement": True}),
        column("c2", "big", "bigint", attributes={"unsigned": True}),
        column("c3", "notes", "longtext"),
        column("c4", "seen", "datetime", params={"fsp": 6}, default=DefaultValue("expression", "CURRENT_TIMESTAMP(6)")),
        column("c5", "status", "enum", params={"values": ["new", "o'brien"]}, not_null=True, default=DefaultValue("literal", "new")),
        column("c6", "doc", "json"),
        column("c7", "flag", "tinyint", params={}, attributes={}),
    ), checks=[{"name": "ck_big", "expression": "(`big` > 0)", "enabled": True}])
    orders = table("shop", "orders", (
        column("o1", "id", "int", primary_key=True, not_null=True),
        column("o2", "customer_id", "int", attributes={"unsigned": True}),
        column("o3", "parent", "int"),
        column("o4", "note", "text"),
    ), foreign_keys=(
        ForeignKeyDraft("k1", "fk_customer", "shop", "customers", (ForeignKeyColumn("o2", "id"),), on_delete="RESTRICT"),
        ForeignKeyDraft("k2", "fk_parent", "shop", "orders", (ForeignKeyColumn("o3", "id"),)),
        ForeignKeyDraft("k3", "fk_elsewhere", "other", "things", (ForeignKeyColumn("o3", "id"),)),
    ), indexes=(IndexDraft("i1", "ft", "FULLTEXT", (IndexColumn("o4"),)),),
        triggers=(TriggerDraft("t1", "trg", "BEFORE", ("INSERT",), "SET NEW.id = NEW.id"),))
    a = table("shop", "a", (column("a1", "id", "int", primary_key=True, not_null=True), column("a2", "b_id", "int")),
              foreign_keys=(ForeignKeyDraft("ka", "fk_a_b", "shop", "b", (ForeignKeyColumn("a2", "id"),)),))
    b = table("shop", "b", (column("b1", "id", "int", primary_key=True, not_null=True), column("b2", "a_id", "int")),
              foreign_keys=(ForeignKeyDraft("kb", "fk_b_a", "shop", "a", (ForeignKeyColumn("b2", "id"),)),))
    return [{"name": "shop", "tables": [customers, orders, a, b], "sequences": [],
             "views": [{"name": "v", "kind": "view", "definition": "CREATE DEFINER=`root`@`%` VIEW `v` AS select 1"}],
             "routines": [{"name": "p", "kind": "procedure", "definition": "CREATE PROCEDURE `p`() BEGIN SELECT 1; END"}]}]


def sqlserver_sales() -> list[dict[str, Any]]:
    customers = table("dbo", "Customers", (
        column("c1", "Id", "int", primary_key=True, not_null=True, attributes={"identity": True, "identitySeed": 100, "identityIncrement": 1}),
        column("c2", "Name", "nvarchar", params={"length": "MAX"}),
        column("c3", "Active", "bit", not_null=True, default=DefaultValue("literal", "1")),
        column("c4", "Created", "datetime2", params={"precision": 7}, default=DefaultValue("expression", "(getdate())")),
        column("c5", "Uid", "uniqueidentifier", default=DefaultValue("expression", "(newid())")),
        column("c6", "Blob", "varbinary", params={"length": "MAX"}),
        column("c7", "Balance", "money"),
        column("c8", "Doubled", None, computed=Computed("([Id]*(2))", True)),
        column("c9", "Variant", "sql_variant"),
    ))
    return [{"name": "dbo", "tables": [customers], "views": [], "routines": [],
             "sequences": [{"name": "Numbers", "dataType": "bigint", "start": "1", "increment": "1", "minimum": "1", "maximum": "100", "cycle": False}]}]


class TypeMappingTests(unittest.TestCase):
    def test_sqlserver_to_mysql_candidates(self):
        item = objects(convert("tsql", "mysql", sqlserver_sales()))["dbo.Customers"]
        types = {column["name"]: column for column in item["columns"]}
        self.assertEqual(types["Name"]["targetType"], "LONGTEXT")
        self.assertEqual(types["Active"]["targetType"], "BOOLEAN")
        self.assertEqual(types["Created"]["targetType"], "DATETIME(6)")
        self.assertTrue(types["Created"]["lossy"])
        self.assertEqual(types["Uid"]["targetType"], "CHAR(36)")
        self.assertEqual(types["Blob"]["targetType"], "LONGBLOB")
        self.assertEqual(types["Balance"]["targetType"], "DECIMAL(19,4)")
        columns = {column["name"]: column for column in item["draft"]["columns"]}
        self.assertTrue(columns["Id"]["attributes"]["autoIncrement"])
        self.assertEqual(item["draft"]["options"]["autoIncrement"], 100)
        self.assertEqual(columns["Created"]["default"], {"kind": "expression", "value": "CURRENT_TIMESTAMP(6)"})
        self.assertEqual(columns["Uid"]["default"], {"kind": "expression", "value": "UUID()"})
        # SQL_VARIANT has no equivalent, and a computed column needs a type on MySQL: both block until resolved.
        self.assertEqual(item["status"], "unsupported")
        self.assertTrue(item["blocking"])

    def test_mysql_to_sqlserver_candidates(self):
        result = convert("mysql", "tsql", mysql_shop())
        item = objects(result)["shop.customers"]
        types = {column["name"]: column for column in item["columns"]}
        self.assertEqual(types["id"]["targetType"], "BIGINT")
        self.assertEqual(types["big"]["targetType"], "DECIMAL(20,0)")
        self.assertEqual(types["notes"]["targetType"], "NVARCHAR(MAX)")
        self.assertTrue(types["notes"]["lossy"])
        self.assertEqual(types["seen"]["targetType"], "DATETIME2(6)")
        self.assertEqual(types["status"]["targetType"], "NVARCHAR(7)")
        self.assertEqual(types["doc"]["targetType"], "NVARCHAR(MAX)")  # SQL Server 2022 has no JSON type
        self.assertEqual(types["flag"]["targetType"], "SMALLINT")
        sql = statements(item)
        self.assertIn("IDENTITY(1,1)", sql)
        self.assertIn("DEFAULT (SYSDATETIME())", sql)
        self.assertIn("CHECK ([status] IN (N'new', N'o''brien'))", sql)
        self.assertIn("CHECK ([big] > 0)", sql)
        self.assertEqual(item["status"], "warning")

    def test_same_dialect_keeps_types_and_drops_what_the_target_lacks(self):
        source = mysql_shop()
        source[0]["tables"][0]["definition"] = replace(source[0]["tables"][0]["definition"], options={"collation": "utf8mb4_0900_ai_ci"})
        item = objects(convert("mysql", "mariadb", source))["shop.customers"]
        self.assertEqual([c["sourceType"] == c["targetType"] for c in item["columns"]], [True] * 7)
        # Offline, MariaDB's collations are typed, so the name is kept; a live target drops collations it does not have.
        self.assertEqual(item["draft"]["options"], {"collation": "utf8mb4_0900_ai_ci"})
        self.assertIn("`status` ENUM('new','o''brien')", statements(item))


class ConversionTests(unittest.TestCase):
    def test_keys_are_deferred_remapped_and_cycles_planned(self):
        result = convert("mysql", "tsql", mysql_shop(), {"shop": "sales"})
        plan = {phase["id"]: [entry["label"] for entry in phase["items"]] for phase in result["plan"]["phases"]}
        self.assertEqual(plan["schemas"], ["sales"])
        self.assertIn("sales.orders", plan["foreign-keys"])
        self.assertEqual(set(plan["foreign-keys"]), {"sales.orders", "sales.a", "sales.b"})
        orders = objects(result)["shop.orders"]
        keys = statements(orders)
        self.assertIn("REFERENCES [sales].[customers]", keys)
        self.assertIn("REFERENCES [sales].[orders]", keys)  # self reference
        self.assertNotIn("fk_elsewhere", keys)
        self.assertNotIn("RESTRICT", keys)
        messages = " ".join(message["message"] for message in orders["messages"])
        self.assertIn("other.things, which is not migrated", messages)
        self.assertIn("FULLTEXT", messages)
        self.assertNotIn("CREATE TABLE", "\n".join(s for entry in result["plan"]["phases"] if entry["id"] == "foreign-keys"
                                                    for item in entry["items"] for s in item["statements"]))

    def test_cross_dialect_modules_and_triggers_block_until_resolved(self):
        result = convert("mysql", "tsql", mysql_shop())
        found = objects(result)
        self.assertEqual(found["shop.v"]["status"], "unsupported")
        self.assertEqual(found["shop.p"]["status"], "unsupported")
        self.assertEqual(found["shop.orders.trg"]["kind"], "trigger")
        self.assertFalse(result["plan"]["complete"])
        self.assertIn(object_key("shop", "view", "v"), result["plan"]["blocked"])
        self.assertNotIn("TRIGGER", result["plan"]["script"])

        resolved = convert("mysql", "tsql", mysql_shop(), overrides={
            object_key("shop", "view", "v"): Override(sql="CREATE VIEW [shop].[v] AS SELECT 1 AS one"),
            object_key("shop", "routine", "p"): Override(excluded=True),
            object_key("shop", "trigger", "orders", "trg"): Override(excluded=True),
        })
        found = objects(resolved)
        self.assertEqual(found["shop.v"]["status"], "manually-resolved")
        self.assertTrue(found["shop.p"]["excluded"])
        self.assertTrue(resolved["plan"]["complete"], resolved["plan"]["blocked"])
        self.assertIn("CREATE VIEW [shop].[v] AS SELECT 1 AS one", resolved["plan"]["script"])
        self.assertNotIn("[shop].[p]", resolved["plan"]["script"])

    def test_same_dialect_modules_are_retargeted(self):
        result = convert("mysql", "mysql", mysql_shop(), {"shop": "copy"})
        view = objects(result)["shop.v"]
        self.assertEqual(view["targetSql"], ["CREATE VIEW `copy`.`v` AS select 1"])
        self.assertIn("DEFINER clause was removed", " ".join(message["message"] for message in view["messages"]))
        self.assertEqual(objects(result)["shop.orders"]["status"], "warning")  # trigger body references need review
        self.assertIn("CREATE TRIGGER", statements(objects(result)["shop.orders"]))

    def test_edited_drafts_are_kept_validated_and_flagged_when_the_source_changes(self):
        first = objects(convert("mysql", "tsql", mysql_shop()))["shop.a"]
        edited = TableDraft(schema="shop", name="a_renamed", columns=(column("a1", "id", "int", primary_key=True, not_null=True),
                                                                       column("a3", "label", "nvarchar", params={"length": 20})))
        key = object_key("shop", "table", "a")
        result = convert("mysql", "tsql", mysql_shop(), overrides={key: Override(draft=edited, basis=first["basis"])})
        item = objects(result)["shop.a"]
        self.assertEqual(item["status"], "manually-resolved")
        self.assertEqual(item["targetName"], "a_renamed")
        self.assertIn("CREATE TABLE [shop].[a_renamed]", statements(item))
        # Other tables' keys follow the rename.
        self.assertIn("REFERENCES [shop].[a_renamed]", statements(objects(result)["shop.b"]))
        stale = objects(convert("mysql", "tsql", mysql_shop(), overrides={key: Override(draft=edited, basis="old")}))["shop.a"]
        self.assertTrue(any("changed after this table was edited" in message["message"] for message in stale["messages"]))
        invalid = replace(edited, columns=(column("a1", "id", "nosuchtype", primary_key=True),))
        failed = objects(convert("mysql", "tsql", mysql_shop(), overrides={key: Override(draft=invalid)}))["shop.a"]
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["targetSql"], [])

    def test_keys_toward_blocked_tables_are_left_out(self):
        source = mysql_shop()
        source[0]["tables"][0]["definition"] = replace(source[0]["tables"][0]["definition"],
                                                       columns=(column("c1", "id", None),))  # unreadable type → blocked
        result = convert("mysql", "tsql", source)
        orders = objects(result)["shop.orders"]
        self.assertNotIn("[shop].[customers]", statements(orders))
        self.assertTrue(any("is left out" in message["message"] for message in orders["messages"]))

    def test_plans_are_deterministic_and_skip_existing_namespaces(self):
        first = convert("tsql", "tsql", sqlserver_sales())
        second = convert("tsql", "tsql", sqlserver_sales())
        self.assertEqual(first["plan"]["fingerprint"], second["plan"]["fingerprint"])
        existing = convert("tsql", "tsql", sqlserver_sales(), existing={"dbo"})
        self.assertNotIn("schemas", [phase["id"] for phase in existing["plan"]["phases"]])
        self.assertIn("CREATE SEQUENCE [dbo].[Numbers] AS bigint START WITH 1", first["plan"]["script"])
        mysql = objects(convert("tsql", "mysql", sqlserver_sales()))["dbo.Numbers"]
        self.assertEqual(mysql["status"], "unsupported")

    def test_hostile_names_are_quoted_for_each_dialect(self):
        name = 'we`ir]d "näme" select'
        schemas = [{"name": "s`]", "tables": [table("s`]", name, (column("x", "from", "int", primary_key=True, not_null=True),))],
                    "views": [], "routines": [], "sequences": []}]
        to_mysql = convert("tsql", "mysql", schemas)
        self.assertIn("CREATE TABLE `s``]`.`we``ir]d \"näme\" select`", to_mysql["plan"]["script"])
        to_sqlserver = convert("mysql", "tsql", schemas)
        self.assertIn("CREATE TABLE [s`]]].[we`ir]]d \"näme\" select]", to_sqlserver["plan"]["script"])
        self.assertIn("[from]", to_sqlserver["plan"]["script"])

    def test_duplicate_target_names_fail(self):
        schemas = [{"name": name, "tables": [table(name, "t", (column("x", "id", "int", primary_key=True, not_null=True),))], "views": [],
                    "routines": [], "sequences": []} for name in ("a", "b")]
        result = convert("mysql", "mysql", schemas, {"a": "same", "b": "same"})
        self.assertTrue(any(item["status"] == "failed" for item in result["objects"]))


class SqlTextTests(unittest.TestCase):
    def test_tokens_round_trip_and_unquote(self):
        text = "SELECT `a``b`, 'it''s', _utf8mb4'x\\'y' -- c\n/* d */ FROM t"
        tokens = sqltext.tokenize(text, "mysql")
        self.assertEqual("".join(token.text for token in tokens), text)
        self.assertEqual([token.value for token in tokens if token.kind == "identifier"], ["a`b"])
        self.assertEqual([token.value for token in tokens if token.kind == "string"], ["it's", "x'y"])
        with self.assertRaises(ValueError):
            sqltext.tokenize("'open", "tsql")

    def test_expressions_translate_quotes_strings_and_functions(self):
        self.assertEqual(sqltext.translate_expression("(`e` like _utf8mb4'%@%') and ifnull(`x`, now()) > 0", "mysql", "tsql").text,
                         "([e] like N'%@%') and ISNULL([x], SYSDATETIME()) > 0")
        translated = sqltext.translate_expression("[Name] = N'O''Brien' AND LEN([Code]) > 0 AND [ISNULL] = 1", "tsql", "mysql")
        self.assertEqual(translated.text, "`Name` = 'O''Brien' AND CHAR_LENGTH(`Code`) > 0 AND `ISNULL` = 1")
        self.assertTrue(translated.rewritten)
        self.assertEqual(sqltext.strip_parentheses("((0))"), "0")
        self.assertEqual(sqltext.strip_parentheses("(a) + (b)"), "(a) + (b)")

    def test_headers_are_retargeted(self):
        mysql = sqltext.rewrite_header("CREATE ALGORITHM=UNDEFINED DEFINER=`ro``ot`@`%` SQL SECURITY DEFINER VIEW `v` AS select 1", "mysql", "s", "v")
        self.assertEqual(mysql.sql, "CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `s`.`v` AS select 1")
        tsql = sqltext.rewrite_header("-- note\nCREATE OR ALTER PROC dbo.[my proc] @a int AS SELECT @a", "tsql", "x]", "my proc")
        self.assertEqual(tsql.sql, "-- note\nCREATE PROCEDURE [x]]].[my proc] @a int AS SELECT @a")
        self.assertIsNone(sqltext.rewrite_header("SELECT 1", "tsql", "s", "v"))

    def test_schema_references_skip_strings_and_comments(self):
        text = "select * from `shop`.t join shop.u where x = 'shop.' -- shop.c"
        rewritten, count = sqltext.rewrite_schema_references(text, "mysql", {"shop": "copy"})
        self.assertEqual(rewritten, "select * from `copy`.t join `copy`.u where x = 'shop.' -- shop.c")
        self.assertEqual(count, 2)


class ConvertApiTests(unittest.TestCase):
    def test_convert_and_designer_endpoints(self):
        app = FastAPI()
        app.include_router(create_migrations_router(ProjectStore(Path(tempfile.mkdtemp())), _NoSessions(), JobRunner(1), PLUGINS))
        client = TestClient(app)
        source = {"engine": "mysql", "product": "MySQL", "versionNumbers": [8, 0, 36]}
        target = {"engine": "sqlserver", "product": "SQL Server", "versionNumbers": [16, 0, 1000], "sessionId": "gone"}
        schema = mysql_shop()[0]
        body = {"source": source, "target": target, "mappings": [{"source": "shop", "target": "shop"}], "existingTargetSchemas": [],
                "schemas": [{"name": "shop", "tables": [{"name": item["name"], "definition": draft_to_json(item["definition"]), "checks": item["checks"]}
                                                        for item in schema["tables"]], "views": schema["views"], "routines": schema["routines"]}],
                "overrides": {object_key("shop", "view", "v"): {"excluded": True}}}
        response = client.post("/api/migrations/convert", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertFalse(response.json()["target"]["live"])
        capabilities = client.post("/api/migrations/designer/capabilities", json={"target": target}).json()
        self.assertEqual(capabilities["capabilities"]["dialect"], "SQL Server")
        draft = draft_to_json(TableDraft(schema="shop", name="t", columns=(column("x", "id", "int", primary_key=True, not_null=True),)))
        plan = client.post("/api/migrations/designer/plan", json={"target": target, "draft": draft}).json()
        self.assertEqual(plan["issues"], [])
        self.assertIn("CREATE TABLE [shop].[t]", plan["script"])
        unknown = client.post("/api/migrations/designer/capabilities", json={"target": {"engine": "postgresql"}})
        self.assertEqual(unknown.status_code, 400)


class _NoSessions:
    def get(self, session_id):
        return None


if __name__ == "__main__":
    unittest.main()
