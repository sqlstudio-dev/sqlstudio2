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

"""Table designer contract, the MySQL and SQL Server designers, a third-party dialect, the service and the API."""

import threading
import unittest
from dataclasses import replace
from typing import Any
from unittest.mock import Mock

import pymssql
import pymysql
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.sql import create_sql_router
from app.database.connection_store import ConnectionProfile
from app.database.session import SqlSession
from app.plugins.base import ConnectorPlugin, MetadataRequest
from app.plugins.loader import PluginRegistry, load_plugins
from app.plugins.mysql_designer import MySqlDesigner
from app.plugins.sqlserver_designer import SqlServerDesigner
from app.plugins.table_designer import (Capabilities, ColumnDraft, Computed, DataType, DefaultValue, DesignerContext, ExpressionSyntax,
                                        TableDesigner, TableDraft, TypeParameter, expression_problem, parse_version)
from app.services.table_designer_service import designer_capabilities, designer_plan

PLUGINS = load_plugins()
MYSQL_PLUGIN = PLUGINS.for_type("mysql")
SQLSERVER_PLUGIN = PLUGINS.for_type("sqlserver")
POSTGRES_PLUGIN = PLUGINS.for_type("postgresql")
MYSQL = MYSQL_PLUGIN.table_designer()
TSQL = SQLSERVER_PLUGIN.table_designer()

MYSQL_8 = DesignerContext("MySQL", (8, 0, 36), "8.0.36", details={
    "sqlMode": {"STRICT_TRANS_TABLES"}, "engines": [("InnoDB", "DEFAULT"), ("MyISAM", "YES")],
    "charsets": [("utf8mb4", "utf8mb4_0900_ai_ci"), ("latin1", "latin1_swedish_ci")],
    "collations": [("utf8mb4_0900_ai_ci", "utf8mb4"), ("latin1_swedish_ci", "latin1")]})
MYSQL_57 = DesignerContext("MySQL", (5, 7, 44), "5.7.44", details={"sqlMode": set()})
MARIADB = DesignerContext("MariaDB", (10, 11, 6), "10.11.6-MariaDB", details={"sqlMode": {"NO_BACKSLASH_ESCAPES"}})
SQLSERVER = DesignerContext("SQL Server", (16, 0, 4135), "16.0.4135.4", "Developer Edition (64-bit)", details={
    "engineEdition": 3, "filegroups": [("PRIMARY", True, "FG"), ("ARCHIVE", False, "FG"), ("MEMORY", False, "FX")], "aliasTypes": [("dbo", "Phone", "nvarchar", 40, 0, 0)]})


def column(id_: str, name: str, type_id: str | None, **fields: Any) -> ColumnDraft:
    return ColumnDraft(id=id_, name=name, type_id=type_id, **fields)


def draft(*columns: ColumnDraft, **fields: Any) -> TableDraft:
    return TableDraft(**{"schema": "app", "name": "customers", "columns": columns, **fields})


def paths(designer: TableDesigner, context: DesignerContext, table: TableDraft) -> dict[str, str]:
    found: dict[str, str] = {}
    for issue in designer.validate(context, table):
        found.setdefault(issue.path, issue.message)
    return found


class ContractTests(unittest.TestCase):
    def test_expressions_stay_one_parenthesised_expression(self):
        syntax = ExpressionSyntax(quotes=(("'", "'"), ("`", "`")), backslash_quotes=("'",), line_comments=("--", "#"))
        for expression in ("NOW()", "CONCAT('a;b', `x)y`)", "'it''s'", r"'a\'b'", "(1 + (2))"):
            self.assertIsNone(expression_problem(expression, syntax), expression)
        for expression, problem in (("1; DROP TABLE t", "';'"), ("1); DROP TABLE t; (1", "parentheses"), ("1) , evil INT, (2", "parentheses"), ("1 -- x", "Comments"),
                                    ("1 /* x */", "Comments"), ("'open", "unterminated"), ("(1", "parentheses"), ("1 # x", "Comments")):
            self.assertIn(problem, expression_problem(expression, syntax) or "", expression)

    def test_generic_rules_cover_names_types_parameters_attributes_and_defaults(self):
        issues = paths(MYSQL, MYSQL_8, draft(
            column("a", "", "int"),
            column("b", "Name", "varchar", params={}),
            column("c", "name", "varchar", params={"length": 70000}),
            column("d", "price", "decimal", params={"scale": 2}),
            column("e", "kind", "enum", params={"values": ["a", "A"]}),
            column("f", "flag", "varchar", params={"length": 5}, attributes={"unsigned": True}),
            column("g", "flag2", "nosuchtype"),
            column("h", "n", "int", not_null=True, default=DefaultValue("null")),
            column("i", "e", "int", default=DefaultValue("expression", "1; DROP")),
            column("j", "x", None), name=""))
        self.assertEqual(issues["name"], "Enter a table name.")
        self.assertEqual(issues["columns.a.name"], "Enter a column name.")
        self.assertEqual(issues["columns.b.params.length"], "VARCHAR needs a length.")
        self.assertEqual(issues["columns.c.name"], "Another column is already named name.")
        self.assertEqual(issues["columns.c.params.length"], "Length must be between 0 and 65535.")
        self.assertEqual(issues["columns.d.params.scale"], "Set the precision before the scale.")
        self.assertEqual(issues["columns.e.params.values"], "Value 'A' is listed twice.")
        self.assertEqual(issues["columns.f.attributes.unsigned"], "Unsigned does not apply to VARCHAR.")
        self.assertEqual(issues["columns.g.type"], "nosuchtype is not a data type of this server.")
        self.assertEqual(issues["columns.h.default"], "A NOT NULL column cannot default to NULL.")
        self.assertEqual(issues["columns.i.default"], "An expression cannot contain ';'.")
        self.assertEqual(issues["columns.j.type"], "Choose a data type.")
        self.assertEqual(paths(MYSQL, MYSQL_8, draft()), {"columns": "Add at least one column."})

    def test_values_are_never_clamped_and_unknown_parameters_are_reported(self):
        issues = paths(MYSQL, MYSQL_8, draft(column("a", "a", "varchar", params={"length": 45, "colour": 1})))
        self.assertEqual(issues, {"columns.a.params.colour": "VARCHAR has no parameter colour."})

    def test_parse_version(self):
        self.assertEqual(parse_version("8.0.36-0ubuntu0.22.04.1"), (8, 0, 36))
        self.assertEqual(parse_version("unknown"), ())


class MySqlCatalogTests(unittest.TestCase):
    @staticmethod
    def types(context: DesignerContext) -> dict[str, DataType]:
        return {item.id: item for item in MYSQL.capabilities(context).data_types}

    @staticmethod
    def attributes(context: DesignerContext) -> dict[str, Any]:
        return {item.id: item for item in MYSQL.capabilities(context).column_attributes}

    def test_catalog_follows_the_server_version(self):
        modern, old = self.types(MYSQL_8), self.types(MYSQL_57)
        self.assertEqual([p.id for p in modern["int"].parameters], [])  # display width deprecated in 8.0.17
        self.assertEqual([p.id for p in old["int"].parameters], ["width"])
        self.assertNotIn("unsigned", modern["decimal"].attributes)
        self.assertIn("unsigned", old["decimal"].attributes)
        self.assertTrue(self.attributes(MYSQL_8)["zerofill"].deprecated)
        self.assertFalse(self.attributes(MYSQL_57)["zerofill"].deprecated)
        self.assertNotIn("binary", self.attributes(MYSQL_8))
        self.assertIn("binary", self.attributes(MARIADB))
        self.assertIn("srid", self.attributes(MYSQL_8))
        self.assertNotIn("srid", self.attributes(MYSQL_57))
        self.assertIn("json", modern)
        self.assertNotIn("json", self.types(replace(MYSQL_57, version=(5, 7, 7))))
        self.assertEqual(modern["geometrycollection"].aliases, ("GEOMCOLLECTION",))
        for name in ("tinyint", "smallint", "mediumint", "int", "bigint", "decimal", "float", "double", "bit", "boolean", "char", "varchar",
                     "nchar", "nvarchar", "tinytext", "text", "mediumtext", "longtext", "enum", "set", "binary", "varbinary", "tinyblob",
                     "blob", "mediumblob", "longblob", "date", "time", "datetime", "timestamp", "year", "geometry", "point", "polygon"):
            self.assertIn(name, modern)
        self.assertEqual(modern["int"].aliases, ("INTEGER",))
        self.assertIsNone(MYSQL.capabilities(replace(MYSQL_57, version=(5, 7, 5))).computed)

    def test_discovered_names_become_choices_and_missing_ones_typed_text(self):
        options = {item.id: item for item in MYSQL.capabilities(MYSQL_8).table_options}
        self.assertEqual(options["engine"].choices, ("InnoDB", "MyISAM"))
        self.assertIn("InnoDB", options["engine"].description)
        fallback = {item.id: item for item in MYSQL.capabilities(MYSQL_57).table_options}
        self.assertEqual((fallback["engine"].kind, fallback["engine"].pattern), ("text", "[A-Za-z0-9_]+"))
        issues = paths(MYSQL, MYSQL_57, draft(column("a", "a", "int"), options={"engine": "InnoDB; DROP"}))
        self.assertEqual(issues["options.engine"], "'InnoDB; DROP' is not a valid engine.")

    def test_discovery_reports_unreadable_catalogs_instead_of_failing(self):
        def query(_connection, sql, _params):
            if sql.startswith("SELECT VERSION()"):
                return [("8.0.36", "ANSI_QUOTES")]
            raise pymysql.OperationalError(1142, "SELECT command denied")
        context = MySqlDesigner(query, pymysql.Error).discover(object())
        self.assertEqual((context.product, context.version), ("MySQL", (8, 0, 36)))
        self.assertEqual(len(context.warnings), 4)
        self.assertIn("SELECT command denied", context.warnings[0])
        maria = MySqlDesigner(lambda *_: [("5.5.5-10.3.39-MariaDB", "")], pymysql.Error).discover(object())
        self.assertEqual((maria.product, maria.version), ("MariaDB", (10, 3, 39)))


class MySqlDdlTests(unittest.TestCase):
    def test_spec_example(self):
        table = draft(
            column("1", "id", "bigint", primary_key=True, not_null=True, attributes={"autoIncrement": True}),
            column("2", "name", "varchar", params={"length": 100}, not_null=True),
            column("3", "status", "enum", params={"values": ["active", "inactive"]}, not_null=True, default=DefaultValue("literal", "active")),
            options={"engine": "InnoDB"})
        plan = MYSQL.plan(MYSQL_8, table)
        self.assertEqual(plan.issues, [])
        self.assertEqual(plan.statements, ["CREATE TABLE `app`.`customers` (\n"
                                           "  `id` BIGINT NOT NULL AUTO_INCREMENT,\n"
                                           "  `name` VARCHAR(100) NOT NULL,\n"
                                           "  `status` ENUM('active','inactive') NOT NULL DEFAULT 'active',\n"
                                           "  PRIMARY KEY (`id`)\n"
                                           ") ENGINE=InnoDB;"])

    def test_names_literals_and_comments_are_quoted_for_any_text(self):
        table = TableDraft(schema="my`db", name="order table", comment="it's \\ done", columns=(
            column("1", "select", "varchar", params={"length": 10}, default=DefaultValue("literal", "a'b\\c"), comment="x'y"),))
        sql = MYSQL.plan(MYSQL_8, table).statements[0]
        self.assertIn("CREATE TABLE `my``db`.`order table`", sql)
        self.assertIn("`select` VARCHAR(10) NULL DEFAULT 'a''b\\\\c' COMMENT 'x''y'", sql)
        self.assertIn("COMMENT='it''s \\\\ done'", sql)
        # With NO_BACKSLASH_ESCAPES a backslash is literal and must not be doubled.
        self.assertIn("DEFAULT 'a''b\\c'", MYSQL.plan(MARIADB, table).statements[0])

    def test_composite_keys_unique_generated_and_expression_defaults(self):
        table = draft(
            column("1", "tenant", "int", primary_key=True),
            column("2", "id", "int", primary_key=True),
            column("3", "email", "varchar", params={"length": 200}, unique=True, attributes={"collation": "utf8mb4_0900_ai_ci"}),
            column("4", "total", "decimal", params={"precision": 10, "scale": 2}, computed=Computed("`a` * 2", persisted=True)),
            column("5", "created", "timestamp", params={"fsp": 3}, default=DefaultValue("expression", "CURRENT_TIMESTAMP(3)"),
                   attributes={"onUpdate": True}),
            column("6", "tags", "json", default=DefaultValue("expression", "JSON_ARRAY()")),
            column("7", "flags", "bit", params={"length": 3}, default=DefaultValue("literal", "101")))
        plan = MYSQL.plan(MYSQL_8, table)
        self.assertEqual(plan.issues, [])
        sql = plan.statements[0]
        self.assertIn("  `tenant` INT NOT NULL,\n  `id` INT NOT NULL,", sql)
        self.assertIn("`email` VARCHAR(200) COLLATE utf8mb4_0900_ai_ci NULL", sql)
        self.assertIn("`total` DECIMAL(10,2) GENERATED ALWAYS AS (`a` * 2) STORED NULL", sql)
        self.assertIn("`created` TIMESTAMP(3) NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)", sql)
        self.assertIn("`tags` JSON NULL DEFAULT (JSON_ARRAY())", sql)
        self.assertIn("`flags` BIT(3) NULL DEFAULT b'101'", sql)
        self.assertIn("  PRIMARY KEY (`tenant`, `id`),\n  UNIQUE (`email`)\n)", sql)
        self.assertEqual(sql.count("PRIMARY KEY"), 1)

    def test_dialect_rules(self):
        issues = paths(MYSQL, MYSQL_57, draft(
            column("1", "a", "int", attributes={"autoIncrement": True}, default=DefaultValue("literal", "1")),
            column("2", "b", "int", primary_key=True, attributes={"autoIncrement": True, "unsigned": True},
                   default=DefaultValue("literal", "-1")),
            column("3", "c", "decimal", params={"precision": 5, "scale": 6}),
            column("4", "d", "text", default=DefaultValue("literal", "x")),
            column("5", "e", "datetime", default=DefaultValue("expression", "NOW() + INTERVAL 1 DAY")),
            column("6", "f", "enum", params={"values": ["x"]}, default=DefaultValue("literal", "y")),
            column("7", "g", "boolean", default=DefaultValue("literal", "yes")),
            column("8", "h ", "int"), name="t"))
        self.assertEqual(issues["columns.1.attributes.autoIncrement"], "An AUTO_INCREMENT column must be in the primary key or unique.")
        self.assertEqual(issues["columns.1.default"], "An AUTO_INCREMENT column cannot have a default.")
        self.assertEqual(issues["columns.2.attributes.autoIncrement"], "Only one AUTO_INCREMENT column is allowed per table.")
        self.assertEqual(issues["columns.2.default"], "An UNSIGNED column cannot default to a negative number.")
        self.assertEqual(issues["columns.3.params.scale"], "The scale cannot be larger than the precision.")
        self.assertEqual(issues["columns.4.default"], "TEXT columns cannot have a literal default.")
        self.assertIn("only accepts CURRENT_TIMESTAMP", issues["columns.5.default"])
        self.assertEqual(issues["columns.6.default"], "'y' is not one of the ENUM values.")
        self.assertEqual(issues["columns.7.default"], "Enter TRUE, FALSE, 1 or 0.")
        self.assertEqual(issues["columns.8.name"], "The column name cannot end with a space.")
        mismatch = paths(MYSQL, MYSQL_8, draft(column("1", "a", "int"), options={"charset": "latin1", "collation": "utf8mb4_0900_ai_ci"}))
        self.assertEqual(mismatch["options.collation"], "utf8mb4_0900_ai_ci cannot be used with latin1.")


class SqlServerTests(unittest.TestCase):
    def test_catalog_is_its_own(self):
        capabilities = TSQL.capabilities(SQLSERVER)
        types = {item.id: item for item in capabilities.data_types}
        for name in ("tinyint", "smallint", "int", "bigint", "bit", "decimal", "numeric", "float", "real", "money", "smallmoney", "char",
                     "varchar", "nchar", "nvarchar", "binary", "varbinary", "date", "time", "datetime", "datetime2", "smalldatetime",
                     "datetimeoffset", "uniqueidentifier", "xml", "sql_variant", "rowversion", "geometry", "geography"):
            self.assertIn(name, types)
        for mysql_only in ("enum", "set", "mediumint", "json", "year", "timestamp"):
            self.assertNotIn(mysql_only, types)
        self.assertEqual(types["rowversion"].aliases, ("TIMESTAMP",))
        self.assertTrue(types["text"].deprecated)
        self.assertEqual(types["nvarchar"].parameters[0].choices, ("MAX",))
        self.assertEqual(types["alias:dbo.Phone"].category, "User-defined")
        self.assertEqual({item.id for item in capabilities.column_attributes}, {"identity", "identitySeed", "identityIncrement", "collation"})
        self.assertFalse(capabilities.computed.type_required)
        options = {item.id: item for item in capabilities.table_options}
        self.assertEqual(options["filegroup"].choices, ("PRIMARY", "ARCHIVE"))
        self.assertIn("dataCompression", options)

    def test_compression_follows_version_and_edition(self):
        standard_2014 = replace(SQLSERVER, version=(12, 0, 6024), details={"engineEdition": 2})
        self.assertNotIn("dataCompression", {o.id for o in TSQL.capabilities(standard_2014).table_options})
        enterprise_2014 = replace(standard_2014, details={"engineEdition": 3})
        self.assertIn("dataCompression", {o.id for o in TSQL.capabilities(enterprise_2014).table_options})

    def test_spec_example_with_comments_and_options(self):
        table = TableDraft(schema="dbo", name="customers", comment="People", options={"filegroup": "ARCHIVE", "dataCompression": "PAGE"}, columns=(
            column("1", "id", "bigint", primary_key=True, attributes={"identity": True, "identitySeed": 1, "identityIncrement": 1}),
            column("2", "name", "nvarchar", params={"length": 100}, not_null=True, comment="Full name"),
            column("3", "created_at", "datetime2", params={"precision": 3}, not_null=True,
                   default=DefaultValue("expression", "SYSUTCDATETIME()")),
            column("4", "notes", "varchar", params={"length": "MAX"}, default=DefaultValue("literal", "n/a"),
                   attributes={"collation": "Latin1_General_CI_AS"}),
            column("5", "total", None, computed=Computed("[a] + [b]", persisted=True), not_null=True),
            column("6", "phone", "alias:dbo.Phone"),
            column("7", "uid", "uniqueidentifier", default=DefaultValue("expression", "NEWID()"))))
        plan = TSQL.plan(SQLSERVER, table)
        self.assertEqual(plan.issues, [])
        self.assertEqual(plan.statements[0], "CREATE TABLE [dbo].[customers] (\n"
                                             "  [id] BIGINT IDENTITY(1,1) NOT NULL,\n"
                                             "  [name] NVARCHAR(100) NOT NULL,\n"
                                             "  [created_at] DATETIME2(3) NOT NULL DEFAULT (SYSUTCDATETIME()),\n"
                                             "  [notes] VARCHAR(MAX) COLLATE Latin1_General_CI_AS NULL DEFAULT 'n/a',\n"
                                             "  [total] AS ([a] + [b]) PERSISTED NOT NULL,\n"
                                             "  [phone] [dbo].[Phone] NULL,\n"
                                             "  [uid] UNIQUEIDENTIFIER NULL DEFAULT (NEWID()),\n"
                                             "  PRIMARY KEY CLUSTERED ([id])\n"
                                             ") ON [ARCHIVE] WITH (DATA_COMPRESSION = PAGE);")
        self.assertEqual(plan.statements[1:], [
            "EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = N'People', @level0type = N'SCHEMA', "
            "@level0name = N'dbo', @level1type = N'TABLE', @level1name = N'customers';",
            "EXEC sys.sp_addextendedproperty @name = N'MS_Description', @value = N'Full name', @level0type = N'SCHEMA', "
            "@level0name = N'dbo', @level1type = N'TABLE', @level1name = N'customers', @level2type = N'COLUMN', @level2name = N'name';"])

    def test_brackets_and_literals_are_escaped(self):
        table = TableDraft(schema="my]schema", name="it's", columns=(
            column("1", "a]b", "nvarchar", params={"length": 5}, default=DefaultValue("literal", "x'y"), comment="c'd"),))
        statements = TSQL.plan(SQLSERVER, table).statements
        self.assertIn("CREATE TABLE [my]]schema].[it's] (\n  [a]]b] NVARCHAR(5) NULL DEFAULT N'x''y'", statements[0])
        self.assertIn("@level1name = N'it''s', @level2type = N'COLUMN', @level2name = N'a]b'", statements[1])

    def test_dialect_rules(self):
        issues = paths(TSQL, SQLSERVER, TableDraft(schema="dbo", name="#temp", columns=(
            column("1", "a", "int", attributes={"identity": True, "identityIncrement": 0}, default=DefaultValue("literal", "1")),
            column("2", "b", "decimal", params={"precision": 10, "scale": 2}, attributes={"identity": True}),
            column("3", "c", "nvarchar", params={"length": "MAX"}, unique=True),
            column("4", "d", "int", computed=Computed("[a] * 2"), not_null=True),
            column("5", "e", "rowversion", default=DefaultValue("expression", "1")),
            column("6", "f", "rowversion"),
            column("7", "g", "int", attributes={"identitySeed": 5}),
            column("8", "h", "nvarchar", params={"length": 4001}),
            column("9", "i", "uniqueidentifier", default=DefaultValue("literal", "not-a-guid")),
            column("10", "j", "varbinary", params={"length": 4}, default=DefaultValue("literal", "abc")),
        )))
        self.assertEqual(issues["name"], "Names starting with # create temporary tables; choose another name.")
        self.assertEqual(issues["columns.1.attributes.identityIncrement"], "The identity increment cannot be 0.")
        self.assertEqual(issues["columns.1.default"], "An IDENTITY column cannot have a default.")
        self.assertEqual(issues["columns.2.attributes.identity"], "Only one IDENTITY column is allowed per table.")
        self.assertEqual(issues["columns.3.unique"], "NVARCHAR(MAX) columns cannot be in a primary key or unique constraint.")
        self.assertEqual(issues["columns.4.type"], "A computed column takes its type from the expression; clear the data type.")
        self.assertEqual(issues["columns.4.notNull"], "Only a persisted computed column can be NOT NULL.")
        self.assertEqual(issues["columns.5.default"], "A ROWVERSION column cannot have a default.")
        self.assertEqual(issues["columns.6.type"], "Only one ROWVERSION column is allowed per table.")
        self.assertEqual(issues["columns.7.attributes.identitySeed"], "Identity seed requires Identity.")
        self.assertEqual(issues["columns.8.params.length"], "Length must be between 1 and 4000.")
        self.assertEqual(issues["columns.9.default"], "Enter a GUID.")
        self.assertEqual(issues["columns.10.default"], "Enter a hexadecimal value such as 0x1F.")

    def test_mysql_attributes_and_types_are_rejected(self):
        issues = paths(TSQL, SQLSERVER, TableDraft(schema="dbo", name="t", columns=(
            column("1", "a", "int", attributes={"autoIncrement": True}), column("2", "b", "enum"))))
        self.assertEqual(issues["columns.1.attributes.autoIncrement"], "autoIncrement is not a column attribute of this server.")
        self.assertEqual(issues["columns.2.type"], "enum is not a data type of this server.")

    def test_discovery_survives_missing_permissions(self):
        def query(_connection, sql, _params):
            if "SERVERPROPERTY" in sql:
                return [("15.0.2000.5", "Standard Edition (64-bit)", 2, "sales", "SQL_Latin1_General_CP1_CI_AS")]
            raise pymssql.OperationalError(229, b"The SELECT permission was denied")
        context = SqlServerDesigner(query, pymssql.Error).discover(object())
        self.assertEqual((context.version, context.details["database"], len(context.warnings)), ((15, 0, 2000, 5), "sales", 4))
        capabilities = TSQL.capabilities(context)
        options = {o.id: o.kind for o in capabilities.table_options}
        self.assertEqual((options["filegroup"], options["dataCompression"]), ("text", "choice"))
        self.assertNotIn("memoryOptimized", options)
        # Without readable catalogs, collations are typed and checked; unverified optional types stay hidden.
        self.assertEqual(capabilities.column_attribute("collation").kind, "text")
        self.assertNotIn("json", {t.id for t in capabilities.data_types})
        self.assertEqual(len(capabilities.warnings), 4)


# --- a third-party dialect, registered without changing anything shared --------------------------------------------


class AcmeDesigner(TableDesigner):
    def discover(self, connection: Any) -> DesignerContext:
        return DesignerContext("AcmeDB", (1, 2), "1.2")

    def capabilities(self, context: DesignerContext) -> Capabilities:
        return Capabilities(dialect="AcmeDB", server_version=context.version_text, default_type="geohash", data_types=(
            DataType("geohash", "GEOHASH", "Spatial", (TypeParameter("precision", "Precision", "integer", min=1, max=12, default=9),)),
            DataType("text", "TEXT", "String")))

    def quote_identifier(self, name: str) -> str:
        return '"' + name.replace('"', '""') + '"'

    def create_table(self, context: DesignerContext, capabilities: Capabilities, draft: TableDraft) -> list[str]:
        columns = ", ".join(f"{self.quote_identifier(c.name)} {capabilities.data_type(c.type_id).sql_name}" for c in draft.columns)
        return [f"CREATE TABLE {self.quote_identifier(draft.name)} ({columns})"]


class AcmeConnector(ConnectorPlugin):
    id, name = "acme", "AcmeDB"

    def __init__(self) -> None:
        self.designer = AcmeDesigner()

    def connect(self, host, port, username, password, database):
        return Mock()

    def describe_columns(self, description):
        return []

    def error_details(self, error):
        return None

    def table_designer(self):
        return self.designer


PROFILE = ConnectionProfile(id="demo", name="Demo", type="acme", host="localhost", port=1, username="u")


class ServiceAndApiTests(unittest.TestCase):
    def setUp(self):
        self.plugin = PluginRegistry([AcmeConnector()]).for_type("acme")
        self.session = SqlSession("s1", Mock(), PROFILE, self.plugin)
        manager = Mock()
        manager.get.side_effect = lambda session_id: self.session if session_id == "s1" else None
        app = FastAPI()
        app.include_router(create_sql_router(manager))
        self.client = TestClient(app)

    def test_a_new_plugin_declares_its_own_types(self):
        self.assertTrue(self.plugin.to_json()["tableDesigner"])
        response = self.client.post("/api/sessions/s1/table-designer/capabilities", json={}).json()
        self.assertEqual(response["type"], "capabilities")
        self.assertEqual([t["sqlName"] for t in response["capabilities"]["dataTypes"]], ["GEOHASH", "TEXT"])
        self.assertEqual(response["capabilities"]["dataTypes"][0]["parameters"][0]["defaultValue"], 9)
        body = {"draft": {"schema": "main", "name": "spots",
                          "columns": [{"id": "c1", "name": "where", "typeId": "geohash", "params": {"precision": 13}}]}}
        plan = self.client.post("/api/sessions/s1/table-designer/plan", json=body).json()
        self.assertEqual(plan, {"type": "plan", "statements": [], "warnings": [], "script": "",
                                "issues": [{"path": "columns.c1.params.precision", "message": "Precision must be between 1 and 12."}]})
        body["draft"]["columns"][0]["params"] = {"precision": 7}
        self.assertEqual(self.client.post("/api/sessions/s1/table-designer/plan", json=body).json()["statements"],
                         ['CREATE TABLE "spots" ("where" GEOHASH)'])

    def test_requests_are_validated_and_sessions_must_exist(self):
        duplicate = {"draft": {"schema": "s", "name": "t", "columns": [{"id": "a", "name": "x"}, {"id": "a", "name": "y"}]}}
        self.assertEqual(self.client.post("/api/sessions/s1/table-designer/plan", json=duplicate).status_code, 422)
        bad_default = {"draft": {"schema": "s", "name": "t", "columns": [{"id": "a", "name": "x", "default": {"kind": "magic"}}]}}
        self.assertEqual(self.client.post("/api/sessions/s1/table-designer/plan", json=bad_default).status_code, 422)
        self.assertEqual(self.client.post("/api/sessions/nope/table-designer/capabilities", json={}).status_code, 404)
        self.assertEqual(self.client.post("/api/sessions/nope/table-designer/plan", json={"draft": {"schema": "s", "name": "t"}}).status_code, 404)

    def test_discovery_runs_once_per_session_unless_refreshed(self):
        self.plugin.designer.discover = Mock(wraps=self.plugin.designer.discover)
        designer_capabilities(self.session)
        designer_plan(self.session, TableDraft(schema="s", name="t", columns=()))
        self.assertEqual(self.plugin.designer.discover.call_count, 1)
        designer_capabilities(self.session, refresh=True)
        self.assertEqual(self.plugin.designer.discover.call_count, 2)

    def test_unsupported_busy_disconnected_and_failing_servers(self):
        postgres = SqlSession("p", Mock(), PROFILE, POSTGRES_PLUGIN)
        self.assertEqual(designer_capabilities(postgres)["error"]["reason"], "unsupported")
        self.assertFalse(POSTGRES_PLUGIN.to_json()["tableDesigner"])

        held, release = threading.Event(), threading.Event()

        def hold():
            with self.session.lock:
                held.set()
                release.wait(5)
        worker = threading.Thread(target=hold)
        worker.start()
        held.wait(5)
        try:
            self.assertEqual(designer_capabilities(self.session, lock_timeout=0.01)["error"]["reason"], "busy")
        finally:
            release.set()
            worker.join()

        self.session.closed = True
        self.assertEqual(designer_capabilities(self.session)["error"]["reason"], "disconnected")

        connection = Mock()
        connection.cursor.side_effect = pymysql.OperationalError(1142, "SELECT command denied")
        mysql = SqlSession("m", connection, PROFILE, MYSQL_PLUGIN)
        self.assertEqual(designer_capabilities(mysql)["error"], {"reason": "unauthorized", "message": "SELECT command denied"})


class SqlServerConnectorTests(unittest.TestCase):
    @staticmethod
    def connection(columns, rows):
        cursor = Mock(description=[(name, 1) for name in columns])
        cursor.fetchall.return_value = rows
        connection = Mock()
        connection.cursor.return_value = cursor
        return connection, cursor

    def test_metadata_uses_parameters_and_sql_server_paging(self):
        connection, cursor = self.connection(["name"], [("dbo",), ("sales",)])
        page = SQLSERVER_PLUGIN.metadata(connection, MetadataRequest(kind="schemas", filter="a[b_", limit=1))
        self.assertEqual(page.items, [{"name": "dbo"}])
        self.assertTrue(page.has_more)
        sql, params = cursor.execute.call_args.args
        self.assertIn("OFFSET %s ROWS FETCH NEXT %s ROWS ONLY", sql)
        self.assertEqual(params, ("%a![b!_%", 0, 2))
        cursor.close.assert_called_once()

    def test_columns_are_described_like_sql_server_writes_types(self):
        names = ["name", "typeName", "baseType", "maxLength", "precision", "scale", "isNullable", "isIdentity", "isComputed",
                 "defaultValue", "comment", "columnKey"]
        connection, cursor = self.connection(names, [
            ("id", "bigint", "bigint", 8, 19, 0, False, True, False, None, "", "PRI"),
            ("name", "nvarchar", "nvarchar", 200, 0, 0, True, False, False, "(N'x')", "Full name", ""),
            ("body", "varchar", "varchar", -1, 0, 0, True, False, False, None, "", ""),
            ("price", "decimal", "decimal", 9, 10, 2, True, False, False, None, "", ""),
            ("at", "datetime2", "datetime2", 8, 27, 3, True, False, False, None, "", ""),
            ("phone", "Phone", "nvarchar", 80, 0, 0, True, False, True, None, "", "")])
        items = SQLSERVER_PLUGIN.metadata(connection, MetadataRequest(kind="columns", schema="dbo", table="t")).items
        self.assertEqual([item["type"] for item in items], ["bigint", "nvarchar(100)", "varchar(max)", "decimal(10,2)", "datetime2(3)", "Phone"])
        self.assertEqual((items[0]["extra"], items[0]["nullable"], items[5]["extra"]), ("IDENTITY", "NO", "COMPUTED"))
        self.assertEqual(cursor.execute.call_args.args[1], ("dbo", "t", "%%", 0, 501))

    def test_errors_are_cleaned_and_classified(self):
        error = pymssql.OperationalError(208, b"Invalid object name 'x'.DB-Lib error message 20018, severity 16:\nGeneral SQL Server error")
        self.assertEqual(SQLSERVER_PLUGIN.error_details(error), {"message": "Invalid object name 'x'.", "code": 208, "sqlState": None})
        self.assertEqual(SQLSERVER_PLUGIN.metadata_failure(pymssql.OperationalError(229, b"denied")), "unauthorized")
        self.assertEqual(SQLSERVER_PLUGIN.metadata_failure(pymssql.OperationalError(20047, b"dead")), "disconnected")
        self.assertIsNone(SQLSERVER_PLUGIN.error_details(ValueError("x")))
        self.assertEqual(SQLSERVER_PLUGIN.to_json()["sqlDialect"], "tsql")


if __name__ == "__main__":
    unittest.main()
