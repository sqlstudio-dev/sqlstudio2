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

"""Indexes, foreign keys, triggers, partitioning, reading existing tables, schema diffs and ALTER plans."""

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
from app.plugins.base import ConnectorPlugin, MetadataPage, TimeSeriesQuerySpec
from app.plugins.loader import PluginRegistry, load_plugins
from app.plugins.mysql_designer import MySqlDesigner
from app.plugins.sqlserver_designer import SqlServerDesigner
from app.plugins.table_designer import (Capabilities, ColumnDraft, Computed, DataType, DefaultValue, DesignerContext, ForeignKeyColumn,
                                        ForeignKeyDraft, IndexColumn, IndexDraft, PartitionDefinition, PartitioningDraft, TableDesigner,
                                        TableDraft, TriggerDraft)
from app.plugins.table_diff import diff_tables

PLUGINS = load_plugins()
SQLSERVER_PLUGIN = PLUGINS.for_type("sqlserver")
MYSQL_8 = DesignerContext("MySQL", (8, 0, 36), "8.0.36", details={
    "sqlMode": set(), "engines": [("InnoDB", "DEFAULT"), ("MyISAM", "YES")], "charsets": [("utf8mb4", "utf8mb4_0900_ai_ci"), ("latin1", "latin1_swedish_ci")],
    "collations": [("utf8mb4_0900_ai_ci", "utf8mb4"), ("latin1_swedish_ci", "latin1")]})
SQLSERVER = DesignerContext("SQL Server", (16, 0, 4135), "16.0.4135.4", "Developer Edition (64-bit)", details={
    "engineEdition": 3, "collation": "SQL_Latin1_General_CP1_CI_AS", "filegroups": [("PRIMARY", True, "FG"), ("MEMORY", False, "FX")],
    "collations": ["Latin1_General_CI_AS", "SQL_Latin1_General_CP1_CI_AS"], "types": {"json": False, "vector": False}})


def column(id_: str, name: str, type_id: str | None, **fields: Any) -> ColumnDraft:
    return ColumnDraft(id=id_, name=name, type_id=type_id, **fields)


def scripted(answers: dict[str, list[tuple]]):
    """A designer query function answering by the first matching fragment of the SQL; unmatched queries return no rows."""
    def query(_connection, sql, _params):
        return next((rows for fragment, rows in answers.items() if fragment in sql), [])
    return query


class DiffTests(unittest.TestCase):
    def test_changes_are_found_by_id(self):
        original = TableDraft(schema="s", name="t", columns=(column("a", "id", "int", primary_key=True), column("b", "name", "varchar", params={"length": 5}),
                                                             column("c", "gone", "int")),
                              indexes=(IndexDraft("i1", "by_name", "INDEX", (IndexColumn("b"),)),))
        modified = replace(original, name="t2", columns=(column("b", "full_name", "varchar", params={"length": 50}), column("a", "id", "int", primary_key=True),
                                                         column("d", "new", "int")),
                           indexes=(IndexDraft("i1", "by_name", "INDEX", (IndexColumn("b", descending=True),)),))
        changes = diff_tables(original, modified)
        self.assertTrue(changes.renamed)
        self.assertEqual([c.name for c in changes.added_columns], ["new"])
        self.assertEqual([c.name for c in changes.dropped_columns], ["gone"])
        self.assertEqual([(c.renamed, c.type_changed) for c in changes.changed_columns], [(True, True)])
        self.assertEqual(changes.moved_columns, ("a",))
        self.assertEqual(([i.name for i in changes.added_indexes], [i.name for i in changes.dropped_indexes]), (["by_name"], ["by_name"]))
        self.assertFalse(changes.primary_key_changed)
        self.assertTrue(diff_tables(original, original).is_empty)
        # Facts read from the server are not part of the definition.
        self.assertTrue(diff_tables(original, replace(original, indexes=(replace(original.indexes[0], origin={"x": 1}),))).is_empty)


class MySqlSectionsTests(unittest.TestCase):
    designer = MySqlDesigner(scripted({}), pymysql.Error)

    def test_create_with_indexes_keys_triggers_and_partitions(self):
        draft = TableDraft(schema="app", name="orders", options={"engine": "InnoDB", "rowFormat": "DYNAMIC", "autoIncrement": 100}, columns=(
            column("c1", "id", "int", primary_key=True, attributes={"autoIncrement": True}),
            column("c2", "customer", "int", not_null=True),
            column("c3", "note", "text")),
            indexes=(IndexDraft("i1", "by_note", "INDEX", (IndexColumn("c3", length=20), IndexColumn("c2", descending=True)), comment="it's"),
                     IndexDraft("i2", "one_customer", "INDEX", (IndexColumn("c2"),), unique=True)),
            foreign_keys=(ForeignKeyDraft("f1", "fk_customer", "app", "customers", (ForeignKeyColumn("c2", "id"),), on_delete="CASCADE"),),
            triggers=(TriggerDraft("t1", "trg_note", "BEFORE", ("INSERT",), "BEGIN\n  SET NEW.note = TRIM(NEW.note);\nEND"),),
            partitioning=PartitioningDraft("RANGE", expression="id", partitions=(PartitionDefinition("p1", "p0", "100"),
                                                                                 PartitionDefinition("p2", "p1", "MAXVALUE"))))
        plan = self.designer.plan(MYSQL_8, draft)
        self.assertEqual(plan.issues, [])
        create, trigger = plan.statements
        self.assertIn("  INDEX `by_note` (`note`(20), `customer` DESC) COMMENT 'it''s',\n  UNIQUE INDEX `one_customer` (`customer`),", create)
        self.assertIn("  CONSTRAINT `fk_customer` FOREIGN KEY (`customer`) REFERENCES `app`.`customers` (`id`) ON DELETE CASCADE\n)", create)
        self.assertIn(") ENGINE=InnoDB ROW_FORMAT=DYNAMIC AUTO_INCREMENT=100\nPARTITION BY RANGE (id) (\n"
                      "  PARTITION `p0` VALUES LESS THAN (100),\n  PARTITION `p1` VALUES LESS THAN (MAXVALUE)\n);", create)
        self.assertEqual(trigger, "CREATE TRIGGER `app`.`trg_note` BEFORE INSERT ON `app`.`orders` FOR EACH ROW BEGIN\n  SET NEW.note = TRIM(NEW.note);\nEND;")
        # The script uses another delimiter because the trigger body has its own ';' — exactly how the editor splits it.
        self.assertTrue(plan.script.startswith("DELIMITER $$\nCREATE TABLE"))
        self.assertTrue(plan.script.endswith("END$$\nDELIMITER ;"))

    def test_section_rules(self):
        draft = TableDraft(schema="app", name="t", columns=(column("c1", "id", "int"), column("c2", "body", "text"), column("c3", "g", "point")),
                           indexes=(IndexDraft("i1", "", "INDEX", ()), IndexDraft("i2", "x", "FULLTEXT", (IndexColumn("c1"),), unique=True),
                                    IndexDraft("i3", "y", "INDEX", (IndexColumn("c2"),)), IndexDraft("i4", "z", "SPATIAL", (IndexColumn("c3"),))),
                           foreign_keys=(ForeignKeyDraft("f1", "fk", "app", "", (), on_delete="SET DEFAULT"),),
                           triggers=(TriggerDraft("t1", "trg", "INSTEAD OF", ("INSERT", "UPDATE"), " "),),
                           partitioning=PartitioningDraft("HASH", expression="id", count=0))
        issues = {issue.path: issue.message for issue in self.designer.validate(MYSQL_8, draft)}
        self.assertEqual(issues["indexes.i1.name"], "Enter a index name.")
        self.assertEqual(issues["indexes.i1.columns"], "Choose at least one column.")
        self.assertEqual(issues["indexes.i2.unique"], "Full-text indexes cannot be unique.")
        self.assertEqual(issues["indexes.i3.columns"], "body is a TEXT; give it a prefix length.")
        self.assertEqual(issues["indexes.i4.columns"], "SPATIAL indexes need NOT NULL spatial columns (g).")
        self.assertEqual(issues["foreignKeys.f1.referencedTable"], "Choose the referenced table.")
        self.assertEqual(issues["foreignKeys.f1.onDelete"], "SET DEFAULT is not available here.")
        self.assertEqual(issues["triggers.t1.timing"], "Choose one of BEFORE, AFTER.")
        self.assertEqual(issues["triggers.t1.events"], "A trigger on this server fires for one event only.")
        self.assertEqual(issues["triggers.t1.body"], "Enter the trigger body.")
        self.assertEqual(issues["partitioning.count"], "Enter a partition count between 1 and 8192.")

    def test_foreign_key_types_are_checked_against_the_referenced_table(self):
        draft = TableDraft(schema="app", name="t", columns=(column("c1", "customer", "int"), column("c2", "code", "varchar", params={"length": 5})),
                           foreign_keys=(ForeignKeyDraft("f1", "fk", "app", "customers", (ForeignKeyColumn("c1", "id"), ForeignKeyColumn("c2", "nope"))),))
        references = {("app", "customers"): [{"name": "id", "type": "int unsigned"}, {"name": "code", "type": "varchar(10)"}]}
        messages = [issue.message for issue in self.designer.validate(MYSQL_8, draft, references)]
        self.assertIn("customer → id: integer type and sign must match (int unsigned).", messages)
        self.assertIn("customers has no column nope.", messages)
        fixed = replace(draft, columns=(column("c1", "customer", "int", attributes={"unsigned": True}), draft.columns[1]),
                        foreign_keys=(replace(draft.foreign_keys[0], columns=(ForeignKeyColumn("c1", "id"), ForeignKeyColumn("c2", "code"))),))
        self.assertEqual(self.designer.validate(MYSQL_8, fixed, references), [])


class MySqlReadAndAlterTests(unittest.TestCase):
    answers = {
        "FROM INFORMATION_SCHEMA.TABLES": [("InnoDB", "utf8mb4_0900_ai_ci", "row_format=DYNAMIC", 7, "People")],
        "FROM INFORMATION_SCHEMA.COLUMNS": [
            ("id", "int unsigned", "NO", None, "auto_increment", "", None, None, None, None),
            ("name", "varchar(100)", "NO", "n/a", "", "Full name", "latin1", "latin1_swedish_ci", None, None),
            ("status", "enum('a','it''s')", "YES", "a", "", "", "utf8mb4", "utf8mb4_0900_ai_ci", None, None),
            ("created", "datetime(3)", "YES", "CURRENT_TIMESTAMP(3)", "DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)", "", None, None, None, None),
            ("total", "decimal(10,2)", "YES", None, "STORED GENERATED", "", None, None, "(`id` * 2)", None),
            ("flags", "bit(3)", "YES", "b'101'", "", "", None, None, None, None)],
        "INFORMATION_SCHEMA.STATISTICS": [("PRIMARY", 0, "id", None, "A", "BTREE", ""), ("by_name", 1, "name", 10, "D", "BTREE", "prefix"),
                                          ("by_name", 1, "status", None, "A", "BTREE", "prefix"), ("fx", 1, None, None, "A", "BTREE", "")],
        "KEY_COLUMN_USAGE": [("fk_parent", "id", "app", "parents", "id", "CASCADE", "NO ACTION")],
        "INFORMATION_SCHEMA.TRIGGERS": [("trg", "BEFORE", "INSERT", "SET NEW.name = UPPER(NEW.name)")],
        "INFORMATION_SCHEMA.PARTITIONS": [("p0", "RANGE", "`id`", "100", None), ("p1", "RANGE", "`id`", "MAXVALUE", None)],
    }

    def setUp(self):
        self.designer = MySqlDesigner(scripted(self.answers), pymysql.Error)
        self.table = self.designer.read_table(object(), MYSQL_8, "app", "people")

    def test_reads_every_section(self):
        table = self.table
        self.assertEqual(table.options, {"engine": "InnoDB", "collation": "utf8mb4_0900_ai_ci", "charset": "utf8mb4", "rowFormat": "DYNAMIC", "autoIncrement": 7})
        self.assertEqual(table.comment, "People")
        by_name = {c.name: c for c in table.columns}
        self.assertEqual((by_name["id"].type_id, by_name["id"].attributes, by_name["id"].primary_key), ("int", {"unsigned": True, "autoIncrement": True}, True))
        self.assertEqual((by_name["name"].params, by_name["name"].default, by_name["name"].attributes),
                         ({"length": 100}, DefaultValue("literal", "n/a"), {"collation": "latin1_swedish_ci", "charset": "latin1"}))
        self.assertEqual(by_name["status"].params, {"values": ["a", "it's"]})
        self.assertEqual((by_name["created"].default, by_name["created"].attributes, by_name["created"].params),
                         (DefaultValue("expression", "CURRENT_TIMESTAMP(3)"), {"onUpdate": True}, {"fsp": 3}))
        self.assertEqual(by_name["total"].computed, Computed("(`id` * 2)", persisted=True))
        self.assertEqual(by_name["flags"].default, DefaultValue("literal", "101"))
        self.assertEqual([(i.name, [(p.length, p.descending) for p in i.columns], i.comment) for i in table.indexes], [("by_name", [(10, True), (None, False)], "prefix")])
        self.assertIn("Index fx uses expressions and is outside the editable table definition.", table.origin["notes"])
        self.assertEqual((table.foreign_keys[0].referenced_table, table.foreign_keys[0].on_delete), ("parents", "CASCADE"))
        self.assertEqual((table.triggers[0].timing, table.triggers[0].events), ("BEFORE", ("INSERT",)))
        self.assertEqual([(p.name, p.values) for p in table.partitioning.partitions], [("p0", "100"), ("p1", "MAXVALUE")])
        self.assertEqual(table.partitioning.expression, "`id`")
        # What was read plans no change at all.
        plan = self.designer.plan(MYSQL_8, table, table)
        self.assertEqual((plan.issues, plan.statements), ([], []))

    def test_alter_plan_orders_drops_changes_and_additions(self):
        old = self.table
        columns = {c.name: c for c in old.columns}
        new = replace(old, name="persons", comment="All people", options={**old.options, "engine": "MyISAM"}, columns=(
            columns["id"], column("new1", "email", "varchar", params={"length": 200}), replace(columns["name"], name="full_name"),
            replace(columns["status"], params={"values": ["a", "it's", "b"]}), columns["total"], columns["created"]),
            indexes=(IndexDraft("n1", "by_email", "INDEX", (IndexColumn("new1"),), unique=True),),
            foreign_keys=(), triggers=(replace(old.triggers[0], body="SET NEW.name = LOWER(NEW.name)"),))
        plan = self.designer.plan(MYSQL_8, new, old)
        self.assertEqual(plan.issues, [])
        self.assertEqual(plan.statements, [
            "ALTER TABLE `app`.`people`\n  DROP FOREIGN KEY `fk_parent`;",
            "DROP TRIGGER `app`.`trg`;",
            "ALTER TABLE `app`.`people`\n  DROP INDEX `by_name`,\n  DROP COLUMN `flags`;",
            "ALTER TABLE `app`.`people`\n  CHANGE COLUMN `name` `full_name` VARCHAR(100) CHARACTER SET latin1 COLLATE latin1_swedish_ci NOT NULL DEFAULT 'n/a' COMMENT 'Full name',\n"
            "  CHANGE COLUMN `status` `status` ENUM('a','it''s','b') NULL DEFAULT 'a';",
            "ALTER TABLE `app`.`people`\n  ADD COLUMN `email` VARCHAR(200) NULL AFTER `id`;",
            # Swapping total and created moves one column, not both.
            "ALTER TABLE `app`.`people`\n  MODIFY COLUMN `created` DATETIME(3) NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) AFTER `total`;",
            "ALTER TABLE `app`.`people`\n  ADD UNIQUE INDEX `by_email` (`email`);",
            "ALTER TABLE `app`.`people` ENGINE=MyISAM COMMENT='All people';",
            "CREATE TRIGGER `app`.`trg` BEFORE INSERT ON `app`.`people` FOR EACH ROW SET NEW.name = LOWER(NEW.name);",
            "RENAME TABLE `app`.`people` TO `app`.`persons`;"])
        messages = [warning.message for warning in plan.warnings]
        self.assertIn("Dropping column flags deletes its data.", messages)
        self.assertIn("Changing the type of status may truncate or convert its data, or fail.", messages)
        self.assertIn("Changing the engine copies the whole table.", messages)
        self.assertIn("Creating unique index by_email fails if existing rows have duplicates.", messages)

    def test_partitioning_can_be_removed_and_options_cannot_be_unset(self):
        plan = self.designer.plan(MYSQL_8, replace(self.table, partitioning=None), self.table)
        self.assertEqual(plan.statements, ["ALTER TABLE `app`.`people` REMOVE PARTITIONING;"])
        options = {k: v for k, v in self.table.options.items() if k != "engine"}
        issues = self.designer.plan(MYSQL_8, replace(self.table, options=options), self.table).issues
        self.assertEqual([issue.path for issue in issues], ["options.engine"])

    def test_ddl_comes_from_the_server_with_triggers(self):
        designer = MySqlDesigner(scripted({"SELECT 1 FROM INFORMATION_SCHEMA.TABLES": [(1,)],
                                           "SHOW CREATE TABLE": [("people", "CREATE TABLE `people` (\n  `id` int\n)")],
                                           "SELECT TRIGGER_NAME": [("trg",)],
                                           "SHOW CREATE TRIGGER": [("trg", "", "CREATE TRIGGER `trg` BEFORE INSERT ON `people` FOR EACH ROW BEGIN SET @a = 1; END")]}),
                                 pymysql.Error)
        script = designer.table_ddl(object(), MYSQL_8, "app", "people")
        self.assertEqual(script, "DELIMITER $$\nCREATE TABLE `people` (\n  `id` int\n)$$\n\n"
                                 "CREATE TRIGGER `trg` BEFORE INSERT ON `people` FOR EACH ROW BEGIN SET @a = 1; END$$\nDELIMITER ;")


class SqlServerSectionsTests(unittest.TestCase):
    designer = SqlServerDesigner(scripted({}), pymssql.Error)

    def test_json_and_vector_only_where_the_server_has_them(self):
        types = lambda context: {t.id for t in self.designer.capabilities(context).data_types}  # noqa: E731
        self.assertFalse({"json", "vector"} & types(SQLSERVER))
        probed = replace(SQLSERVER, version=(17, 0, 100), details={**SQLSERVER.details, "types": {"json": True, "vector": True}})
        self.assertTrue({"json", "vector"} <= types(probed))
        vector = self.designer.capabilities(probed).data_type("vector")
        self.assertEqual((vector.parameters[0].min, vector.parameters[0].max), (1, 1998))

    def test_create_with_constraints_indexes_temporal_and_triggers(self):
        draft = TableDraft(schema="dbo", name="orders", columns=(
            column("c1", "id", "int", primary_key=True), column("c2", "code", "nvarchar", params={"length": 20}, not_null=True),
            column("c3", "customer", "int"), column("c4", "valid_from", "datetime2", params={"precision": 7}),
            column("c5", "valid_to", "datetime2", params={"precision": 7})),
            options={"systemVersioning": True, "periodStart": "c4", "periodEnd": "c5", "historyTable": "orders_history"},
            indexes=(IndexDraft("i1", "uq_code", "NONCLUSTERED", (IndexColumn("c2"),), unique=True, constraint=True),
                     IndexDraft("i2", "ux_code_customer", "NONCLUSTERED", (IndexColumn("c3", descending=True),), unique=True,
                                included=("c2",), filter="[customer] IS NOT NULL"),
                     IndexDraft("i3", "cx_customer", "CLUSTERED", (IndexColumn("c3"),))),
            foreign_keys=(ForeignKeyDraft("f1", "fk_customer", "dbo", "customers", (ForeignKeyColumn("c3", "id"),), on_delete="SET NULL"),),
            triggers=(TriggerDraft("t1", "trg_orders", "AFTER", ("INSERT", "UPDATE"), "BEGIN\n  SET NOCOUNT ON;\nEND"),))
        plan = self.designer.plan(SQLSERVER, draft)
        self.assertEqual(plan.issues, [])
        create = plan.statements[0]
        self.assertIn("  [valid_from] DATETIME2(7) GENERATED ALWAYS AS ROW START NOT NULL,", create)
        # A clustered index of its own makes the primary key nonclustered.
        self.assertIn("  PRIMARY KEY NONCLUSTERED ([id]),\n  CONSTRAINT [uq_code] UNIQUE NONCLUSTERED ([code]),", create)
        self.assertIn("  CONSTRAINT [fk_customer] FOREIGN KEY ([customer]) REFERENCES [dbo].[customers] ([id]) ON DELETE SET NULL,", create)
        self.assertIn("  PERIOD FOR SYSTEM_TIME ([valid_from], [valid_to])\n) WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = [dbo].[orders_history]));", create)
        self.assertEqual(plan.statements[1:], [
            "CREATE UNIQUE NONCLUSTERED INDEX [ux_code_customer] ON [dbo].[orders] ([customer] DESC) INCLUDE ([code]) WHERE [customer] IS NOT NULL;",
            "CREATE CLUSTERED INDEX [cx_customer] ON [dbo].[orders] ([customer]);",
            "CREATE TRIGGER [dbo].[trg_orders] ON [dbo].[orders]\nAFTER INSERT, UPDATE\nAS\nBEGIN\n  SET NOCOUNT ON;\nEND"])
        self.assertEqual(plan.script.count("\nGO\n"), 3)
        self.assertTrue(plan.script.endswith("\nGO"))

    def test_partition_function_scheme_and_memory_rules(self):
        partitioned = TableDraft(schema="dbo", name="events", columns=(column("c1", "id", "int", primary_key=True), column("c2", "at", "date")),
                                 partitioning=PartitioningDraft("RANGE RIGHT", columns=("c1",), settings={"function": "pf_id", "scheme": "ps_id"},
                                                                partitions=(PartitionDefinition("b1", "", "1000"), PartitionDefinition("b2", "", "2000"))))
        statements = self.designer.plan(SQLSERVER, partitioned).statements
        self.assertEqual(statements[:2], ["CREATE PARTITION FUNCTION [pf_id] (INT) AS RANGE RIGHT FOR VALUES (1000, 2000);",
                                          "CREATE PARTITION SCHEME [ps_id] AS PARTITION [pf_id] ALL TO ([PRIMARY]);"])
        self.assertTrue(statements[2].endswith(") ON [ps_id] ([id]);"))
        wrong = replace(partitioned, partitioning=replace(partitioned.partitioning, columns=("c2",)), options={"memoryOptimized": True, "filegroup": "PRIMARY"})
        paths = {issue.path for issue in self.designer.validate(SQLSERVER, wrong)}
        self.assertTrue({"partitioning.columns", "partitioning", "options.filegroup"} <= paths)

    def test_reference_types_must_match_in_length(self):
        draft = TableDraft(schema="dbo", name="t", columns=(column("c1", "code", "nvarchar", params={"length": 10}),),
                           foreign_keys=(ForeignKeyDraft("f1", "fk", "dbo", "codes", (ForeignKeyColumn("c1", "code"),)),))
        messages = [issue.message for issue in self.designer.validate(SQLSERVER, draft, {("dbo", "codes"): [{"name": "code", "type": "nvarchar(20)"}]})]
        self.assertEqual(messages, ["code → code: the length, precision or scale must match (nvarchar(20))."])


class SqlServerReadAndAlterTests(unittest.TestCase):
    answers = {
        "FROM sys.tables t": [(42, "PRIMARY", "FG", "Orders", 0, None, False, None)],
        "data_compression_desc": [("NONE",)],
        "FROM sys.columns c JOIN sys.types": [
            (1, "id", "int", "int", False, "sys", 4, 10, 0, False, None, True, 1, 1, None, None, None, None, None, None),
            (2, "code", "nvarchar", "nvarchar", False, "sys", 40, 0, 0, False, "Latin1_General_CI_AS", False, None, None, None, None,
             "DF_orders_code", "(N'x')", "The code", None),
            (3, "total", None, None, False, "sys", 8, 0, 0, True, None, False, None, None, "([id]*(2))", True, None, None, None, None)],
        "sys.key_constraints": [("PK_orders", "id")],
        "FROM sys.indexes i JOIN sys.index_columns": [(2, "uq_code", "NONCLUSTERED", True, True, None, "code", False, False),
                                                      (3, "ix_total", "NONCLUSTERED", False, False, "([total]>(0))", "total", False, False)],
        "FROM sys.foreign_keys": [],
        "FROM sys.triggers": [("trg", False, "CREATE TRIGGER [dbo].[trg] ON [dbo].[orders]\nAFTER INSERT, DELETE\nAS\nBEGIN\n  SET NOCOUNT ON;\nEND",
                               "INSERT,DELETE")],
    }

    def setUp(self):
        self.designer = SqlServerDesigner(scripted(self.answers), pymssql.Error)
        self.table = self.designer.read_table(object(), SQLSERVER, "dbo", "orders")

    def test_reads_constraints_defaults_and_triggers(self):
        table = self.table
        by_name = {c.name: c for c in table.columns}
        self.assertEqual(table.origin["primaryKey"], "PK_orders")
        self.assertEqual(by_name["id"].attributes, {"identity": True, "identitySeed": 1, "identityIncrement": 1})
        self.assertEqual((by_name["code"].params, by_name["code"].default, by_name["code"].origin, by_name["code"].attributes),
                         ({"length": 20}, DefaultValue("literal", "x"), {"defaultConstraint": "DF_orders_code"}, {"collation": "Latin1_General_CI_AS"}))
        self.assertEqual(by_name["total"].computed, Computed("[id]*(2)", True))
        self.assertEqual([(i.name, i.constraint, i.filter) for i in table.indexes], [("uq_code", True, ""), ("ix_total", False, "[total]>(0)")])
        self.assertEqual((table.triggers[0].events, table.triggers[0].body), (("INSERT", "DELETE"), "BEGIN\n  SET NOCOUNT ON;\nEND"))
        self.assertEqual(self.designer.plan(SQLSERVER, table, table).statements, [])

    def test_alter_uses_the_names_read_from_the_server(self):
        old = self.table
        code = next(c for c in old.columns if c.name == "code")
        new = replace(old, columns=(old.columns[0], replace(code, name="sku", params={"length": 30}, default=DefaultValue("literal", "y"), comment=""),
                                    old.columns[2], column("n1", "added", "bit", default=DefaultValue("literal", "0"), not_null=True)),
                      indexes=(old.indexes[1],), options={**old.options, "dataCompression": "PAGE"})
        plan = self.designer.plan(SQLSERVER, new, old)
        self.assertEqual(plan.issues, [])
        self.assertEqual(plan.statements, [
            "ALTER TABLE [dbo].[orders] DROP CONSTRAINT [uq_code];",
            "EXEC sp_rename N'[dbo].[orders].[code]', N'sku', N'COLUMN';",
            "ALTER TABLE [dbo].[orders] DROP CONSTRAINT [DF_orders_code];",
            "ALTER TABLE [dbo].[orders] ALTER COLUMN [sku] NVARCHAR(30) COLLATE Latin1_General_CI_AS NOT NULL;",
            "ALTER TABLE [dbo].[orders] ADD CONSTRAINT [DF_orders_sku] DEFAULT N'y' FOR [sku];",
            "EXEC sys.sp_dropextendedproperty @name = N'MS_Description', @level0type = N'SCHEMA', @level0name = N'dbo', @level1type = N'TABLE', "
            "@level1name = N'orders', @level2type = N'COLUMN', @level2name = N'sku';",
            "ALTER TABLE [dbo].[orders] ADD [added] BIT NOT NULL CONSTRAINT [DF_orders_added] DEFAULT 0;",
            "ALTER TABLE [dbo].[orders] REBUILD WITH (DATA_COMPRESSION = PAGE);"])
        self.assertIn("sp_rename does not update code that refers to code.", [w.message for w in plan.warnings])

    def test_changes_sql_server_cannot_make_in_place(self):
        old = self.table
        reordered = replace(old, columns=(old.columns[1], old.columns[0], old.columns[2]))
        identity = replace(old, columns=(replace(old.columns[0], attributes={}), *old.columns[1:]))
        early = replace(old, columns=(column("n1", "first", "int"), *old.columns))
        for draft, path in ((reordered, "columns"), (identity, "columns.col-1.attributes.identity"), (early, "columns")):
            self.assertIn(path, [issue.path for issue in self.designer.plan(SQLSERVER, draft, old).issues])

    def test_dropping_a_unique_index_or_constraint(self):
        dropped = replace(self.table, indexes=())
        self.assertEqual(self.designer.plan(SQLSERVER, dropped, self.table).statements,
                         ["ALTER TABLE [dbo].[orders] DROP CONSTRAINT [uq_code];", "DROP INDEX [ix_total] ON [dbo].[orders];"])


class SqlServerConnectorTests(unittest.TestCase):
    def test_cancel_sends_an_attention_on_the_session_connection(self):
        connection = Mock()
        self.assertTrue(SQLSERVER_PLUGIN.cancel(connection, "h", 1, "u", "p"))
        connection._conn.cancel.assert_called_once_with()
        self.assertTrue(SQLSERVER_PLUGIN.visualization_capabilities()["queryCancellation"])

    def test_time_series_queries(self):
        spec = TimeSeriesQuerySpec(sql="SELECT at, v, device FROM readings;", time_column="at", value_columns=("v",), group_column="device",
                                   aggregation="avg", interval_seconds=60, since="2026-01-01 00:00:00", limit=500)
        sql = SQLSERVER_PLUGIN.time_series_query(spec)
        bucket = "DATEADD(SECOND, (DATEDIFF_BIG(SECOND, '2000-01-01', [q].[at]) / 60) * 60, CAST('2000-01-01' AS datetime2))"
        self.assertEqual(sql, f"SELECT TOP (500) {bucket} AS [at], [q].[device] AS [device], AVG(CAST([q].[v] AS float)) AS [v] "
                              "FROM (SELECT at, v, device FROM readings) AS [q] WHERE [q].[at] >= N'2026-01-01 00:00:00' "
                              f"GROUP BY {bucket}, [q].[device] ORDER BY [at]")
        window = SQLSERVER_PLUGIN.time_series_query(TimeSeriesQuerySpec(sql="SELECT * FROM r", time_column="at", limit=10))
        self.assertEqual(window, "SELECT TOP (10) [q].* FROM (SELECT * FROM r) AS [q] ORDER BY [q].[at]")
        with self.assertRaises(ValueError):
            SQLSERVER_PLUGIN.time_series_query(TimeSeriesQuerySpec(sql="SELECT * FROM r ORDER BY at", time_column="at"))
        with self.assertRaises(ValueError):
            SQLSERVER_PLUGIN.time_series_query(TimeSeriesQuerySpec(sql="DELETE FROM r", time_column="at"))


# --- the API, with a third-party plugin that reads tables and browses schemas ---------------------------------------


class AcmeDesigner(TableDesigner):
    def discover(self, connection):
        return DesignerContext("AcmeDB", (1,), "1")

    def capabilities(self, context):
        return Capabilities(dialect="AcmeDB", server_version="1", default_type="int", alter=True,
                            data_types=(DataType("int", "INT", "Integer"), DataType("text", "TEXT", "String")),
                            foreign_keys=__import__("app.plugins.table_designer", fromlist=["ForeignKeySupport"]).ForeignKeySupport(
                                on_delete=("CASCADE",), on_update=("CASCADE",), default_action=""))

    def quote_identifier(self, name):
        return '"' + name.replace('"', '""') + '"'

    def create_table(self, context, capabilities, draft):
        return [f"CREATE TABLE {self.quote_identifier(draft.name)} (...)"]

    def alter_table(self, context, capabilities, changes):
        return [f"ALTER TABLE {self.quote_identifier(changes.original.name)} ADD {self.quote_identifier(c.name)}" for c in changes.added_columns]

    def read_table(self, connection, context, schema, table):
        if table == "missing":
            raise LookupError("Table main.missing does not exist.")
        return TableDraft(schema=schema, name=table, columns=(ColumnDraft("col-1", "id", "int", primary_key=True, origin={"pk": "pk_t"}),))

    def rename_table(self, context, schema, table, new_name):
        return [f"ALTER TABLE {self.quote_identifier(table)} RENAME TO {self.quote_identifier(new_name)}"]

    def reference_problem(self, column, data_type, referenced_type):
        return None if referenced_type.upper() == (data_type.sql_name if data_type else "") else f"needs {referenced_type}"


class AcmeConnector(ConnectorPlugin):
    id, name = "acme", "AcmeDB"

    def __init__(self):
        self.designer = AcmeDesigner()

    def connect(self, host, port, username, password, database):
        return Mock()

    def describe_columns(self, description):
        return []

    def error_details(self, error):
        return None

    def table_designer(self):
        return self.designer

    def schema_browser(self):
        return True

    def metadata(self, connection, request):
        return MetadataPage(items=[{"name": "id", "type": "text"}] if request.table == "parents" else [], has_more=False)


class DesignerApiTests(unittest.TestCase):
    def setUp(self):
        plugin = PluginRegistry([AcmeConnector()]).for_type("acme")
        self.session = SqlSession("s1", Mock(), ConnectionProfile(id="a", name="A", type="acme", host="h", port=1, username="u"), plugin)
        manager = Mock()
        manager.get.side_effect = lambda session_id: self.session if session_id == "s1" else None
        app = FastAPI()
        app.include_router(create_sql_router(manager))
        self.client = TestClient(app)

    def post(self, path, body):
        return self.client.post(f"/api/sessions/s1/table-designer/{path}", json=body).json()

    def test_definition_alter_plan_rename_and_ddl(self):
        definition = self.post("definition", {"schema": "main", "table": "t"})["definition"]
        self.assertEqual(definition["columns"][0]["origin"], {"pk": "pk_t"})
        self.assertEqual(definition["indexes"], [])
        draft = {**definition, "columns": [*definition["columns"], {"id": "n1", "name": "note", "typeId": "text"}]}
        plan = self.post("plan", {"draft": draft, "original": definition})
        self.assertEqual((plan["issues"], plan["statements"]), ([], ['ALTER TABLE "t" ADD "note"']))
        self.assertEqual(self.post("plan", {"draft": definition, "original": definition})["statements"], [])
        rename = self.post("rename", {"schema": "main", "table": "t", "newName": "u"})
        self.assertEqual(rename["statements"], ['ALTER TABLE "t" RENAME TO "u"'])
        self.assertEqual(self.post("rename", {"schema": "main", "table": "t", "newName": "t"})["issues"][0]["message"], "Enter a different name.")
        self.assertEqual(self.post("ddl", {"schema": "main", "table": "t"}), {"type": "ddl", "script": 'CREATE TABLE "t" (...)'})
        self.assertEqual(self.post("definition", {"schema": "main", "table": "missing"})["error"],
                         {"reason": "missing", "message": "Table main.missing does not exist."})

    def test_plans_check_foreign_keys_against_the_referenced_table(self):
        draft = {"schema": "main", "name": "kids", "columns": [{"id": "c1", "name": "parent", "typeId": "int"}],
                 "foreignKeys": [{"id": "f1", "name": "fk", "referencedSchema": "main", "referencedTable": "parents",
                                  "columns": [{"columnId": "c1", "referencedColumn": "id"}]}]}
        self.assertEqual(self.post("plan", {"draft": draft})["issues"], [{"path": "foreignKeys.f1.columns", "message": "parent → id: needs text"}])


if __name__ == "__main__":
    unittest.main()
