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
import uuid
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from unittest.mock import Mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.migrations import create_migrations_router
from app.migration import transfer
from app.migration.execution import ExecutionStore
from app.migration.jobs import JobRunner
from app.migration.projects import ProjectStore
from app.migration.transfer import (ColumnPlan, MultisetHash, Spatial, Sql, TablePlan, ValueProblem, adapt, canonical, decode_key, encode_key,
                                    plan_fingerprint, resume_state, spatial_problem, stable_key, summarize_transfer)
from app.plugins.loader import load_plugins
from app.plugins.table_designer import ColumnDraft, Computed, DefaultValue, IndexColumn, IndexDraft, TableDraft


class ValueTests(unittest.TestCase):
    def test_values_keep_nulls_precision_and_content(self):
        self.assertIsNone(adapt(None, "tsql", "nvarchar", "varchar"))
        self.assertEqual(adapt("", "tsql", "nvarchar", "varchar"), "")
        self.assertEqual(adapt(Decimal("12345678901234567890.123456"), "tsql", "decimal", "decimal"), Decimal("12345678901234567890.123456"))
        self.assertEqual(adapt(2 ** 63 + 5, "tsql", "decimal", "bigint"), 2 ** 63 + 5)
        self.assertEqual(adapt("zoë 😀", "mysql", "varchar", "nvarchar"), "zoë 😀")
        # pymssql would send ASCII-looking or empty bytes as text; a bytearray always goes as 0x…
        self.assertEqual(adapt(b"", "tsql", "varbinary", "longblob"), bytearray())
        self.assertIsInstance(adapt(b"ab", "tsql", "varbinary", "blob"), bytearray)
        self.assertEqual(adapt(b"\x01", "tsql", "bit", "bit"), 1)
        guid = uuid.UUID("6f9619ff-8b86-d011-b42d-00c04fc964ff")
        self.assertEqual(adapt(guid, "mysql", "char", "uniqueidentifier"), "6f9619ff-8b86-d011-b42d-00c04fc964ff")
        self.assertEqual(adapt(True, "mysql", "boolean", "bit"), 1)

    def test_temporal_values(self):
        precise = datetime(2026, 1, 2, 3, 4, 5, 123456)
        self.assertEqual(adapt(precise, "tsql", "datetime2", "datetime"), "2026-01-02 03:04:05.123456")
        self.assertEqual(adapt(precise, "tsql", "datetime", "datetime"), precise)
        offset = datetime(2026, 1, 1, 12, 0, tzinfo=timezone(timedelta(hours=2)))
        self.assertEqual(adapt(offset, "mysql", "datetime", "datetimeoffset"), datetime(2026, 1, 1, 10, 0))  # the same instant, in UTC
        self.assertEqual(adapt(timedelta(hours=13, seconds=1), "tsql", "time", "time"), "13:00:01.000000")
        with self.assertRaises(ValueProblem):
            adapt(timedelta(hours=30), "tsql", "time", "time")  # a MySQL duration beyond a time of day
        self.assertEqual(adapt(date(2026, 2, 3), "tsql", "date", "date"), "2026-02-03")

    def test_canonical_forms_agree_across_drivers(self):
        self.assertEqual(canonical(True, False, "bit"), canonical(1, False, "boolean"))
        self.assertEqual(canonical(Decimal("10.5000"), False, None), canonical(Decimal("10.5"), False, None))
        self.assertEqual(canonical(5, False, None), canonical(Decimal("5"), False, None))
        self.assertEqual(canonical(b"\x01", False, "bit"), canonical(True, False, None))
        self.assertEqual(canonical(timedelta(hours=1), False, None), canonical(time(1, 0), False, None))
        self.assertEqual(canonical("ab  ", True, None), canonical("ab", True, None))
        self.assertNotEqual(canonical("ab  ", False, None), canonical("ab", False, None))
        self.assertNotEqual(canonical(None, False, None), canonical("", False, None))

    def test_checksums_ignore_row_order(self):
        rows = [("1", "a"), ("2", "b"), ("3", "\x00N")]
        first, second = MultisetHash(), MultisetHash()
        for row in rows:
            first.add(row)
        for row in reversed(rows):
            second.add(row)
        self.assertEqual(first.hexdigest(), second.hexdigest())
        second.add(("4", "d"))
        self.assertNotEqual(first.hexdigest(), second.hexdigest())

    def test_keys_round_trip_through_the_journal(self):
        key = (2 ** 70, Decimal("1.50"), "zoë", b"\x00\xff", datetime(2026, 1, 1, 0, 0, 0, 1), date(2026, 1, 1), None,
               uuid.uuid4(), timedelta(seconds=90), time(23, 59, 59, 999999), True, 1.25)
        self.assertEqual(decode_key(encode_key(key)), key)


class SqlTests(unittest.TestCase):
    def test_keyset_conditions_and_hostile_names(self):
        sql = Sql("tsql")
        statement, params = sql.select("s%", "t]x", ["a", "b"], ["a", "b"], (1, "z"))
        self.assertEqual(statement, "SELECT [a], [b] FROM [s%%].[t]]x] WHERE ([a] > %s) OR ([a] = %s AND [b] > %s) ORDER BY [a], [b]")
        self.assertEqual(params, (1, 1, "z"))
        statement, params = Sql("mysql").count_between("s", "t", ["k"], (5,), (9,))
        self.assertEqual(statement, "SELECT COUNT(*) FROM `s`.`t` WHERE ((`k` > %s)) AND NOT ((`k` > %s))")
        self.assertEqual(params, (5, 9))

    def test_sql_server_inserts_respect_parameter_limits(self):
        rows = [(index, "x") for index in range(2500)]
        statements = Sql("tsql").insert("s", "t", ["id", "name"], rows, None, None)
        self.assertEqual([len(params) // 2 for _, (_, params) in statements], [1000, 1000, 500])
        wide = Sql("tsql").insert("s", "t", [f"c{index}" for index in range(100)], [(0,) * 100] * 50, None, None)
        self.assertTrue(all(len(params) <= 2000 for _, (_, params) in wide))

    def test_upserts_per_dialect(self):
        [(kind, (sql, rows))] = Sql("mysql").insert("s", "t", ["id", "name"], [(1, "a")], ["id"], None)
        self.assertEqual(kind, "many")
        self.assertTrue(sql.endswith("ON DUPLICATE KEY UPDATE `name` = VALUES(`name`)"))
        [(_, (merge, params))] = Sql("tsql").insert("s", "t", ["id", "name"], [(1, "a")], ["id"], "id")
        self.assertIn("MERGE INTO [s].[t] AS t USING (VALUES (%s, %s)) AS s ([id], [name]) ON t.[id] = s.[id]", merge)
        self.assertIn("WHEN MATCHED THEN UPDATE SET t.[name] = s.[name]", merge)
        self.assertNotIn("t.[id] = s.[id] WHEN MATCHED THEN UPDATE SET t.[id]", merge)  # identity columns are never updated


def draft(**extra) -> TableDraft:
    columns = (ColumnDraft("c1", "id", "int", primary_key=True, not_null=True, attributes={"identity": True}),
               ColumnDraft("c2", "code", "varchar", not_null=True), ColumnDraft("c3", "note", "text"))
    return TableDraft(schema="s", name="t", columns=extra.pop("columns", columns), **extra)


class PlanTests(unittest.TestCase):
    def test_stable_keys(self):
        self.assertEqual(stable_key(draft()), ["id"])
        no_primary = draft(columns=(ColumnDraft("c1", "id", "int"), ColumnDraft("c2", "code", "varchar", not_null=True)),
                           indexes=(IndexDraft("i", "u", "INDEX", (IndexColumn("c2"),), unique=True),))
        self.assertEqual(stable_key(no_primary), ["code"])
        nullable = draft(columns=(ColumnDraft("c1", "id", "int"),), indexes=(IndexDraft("i", "u", "INDEX", (IndexColumn("c1"),), unique=True),))
        self.assertEqual(stable_key(nullable), [])

    def test_column_mapping_blocks_what_cannot_be_written(self):
        plan = TablePlan("k", "s", "t", "s2", "t2")
        target = draft(columns=(ColumnDraft("c1", "id", "int", primary_key=True, attributes={"identity": True}),
                                ColumnDraft("c2", "code", "varchar", not_null=True),
                                ColumnDraft("c4", "total", None, computed=Computed("[id] * 2")),
                                ColumnDraft("c5", "required", "int", not_null=True),
                                ColumnDraft("c6", "defaulted", "int", not_null=True, default=DefaultValue("literal", "0"))))
        transfer._map_columns(plan, draft(), target, None)
        self.assertEqual([(column.source, column.target, column.identity) for column in plan.columns], [("id", "id", True), ("code", "code", False)])
        self.assertTrue(any("required" in error for error in plan.errors))
        self.assertFalse(any("defaulted" in error for error in plan.errors))
        self.assertTrue(any("note has no target column" in warning for warning in plan.warnings))
        renamed = TablePlan("k", "s", "t", "s2", "t2")
        transfer._map_columns(renamed, draft(), draft(columns=(ColumnDraft("x", "ident", "int"),)), [{"source": "id", "target": "ident"}])
        self.assertEqual([(column.source, column.target) for column in renamed.columns], [("id", "ident")])

    def test_fingerprints_ignore_row_counts(self):
        plan = TablePlan("k", "s", "t", "s", "t", [ColumnPlan("a", "a", "int", "int")], [("a", "a")], target_rows=0)
        moved = TablePlan("k", "s", "t", "s", "t", [ColumnPlan("a", "a", "int", "int")], [("a", "a")], target_rows=99, estimated_rows=5)
        self.assertEqual(plan_fingerprint([plan]), plan_fingerprint([moved]))
        changed = TablePlan("k", "s", "t", "s", "t", [ColumnPlan("a", "b", "int", "int")], [("a", "b")])
        self.assertNotEqual(plan_fingerprint([plan]), plan_fingerprint([changed]))


class SpatialTests(unittest.TestCase):
    def test_spatial_values_travel_as_wkb_and_srid(self):
        mysql = Sql("mysql", {"shape": "geometry"}, long_lat=True)
        statement, _ = mysql.select("s", "t", ["id", "shape"], ["id"], None)
        self.assertEqual(statement, "SELECT `id`, ST_AsBinary(`shape`, 'axis-order=long-lat'), ST_SRID(`shape`) FROM `s`.`t` ORDER BY `id`")
        self.assertEqual(mysql.layout(["id", "shape"]), [1, 2])
        self.assertEqual(Sql.fold((1, b"", 4326), [1, 2]), (1, Spatial(b"", 4326)))
        self.assertEqual(Sql.fold((2, None, None), [1, 2]), (2, None))
        [(kind, (insert, params))] = mysql.insert("s", "t", ["id", "shape"], [(1, Spatial(b"", 4326)), (2, None)], None, None)
        self.assertEqual(kind, "one")
        self.assertIn("VALUES (%s, ST_GeomFromWKB(%s, %s, 'axis-order=long-lat')), (%s, ST_GeomFromWKB(%s, %s, 'axis-order=long-lat'))", insert)
        self.assertEqual(params, (1, b"", 4326, 2, None, 0))
        tsql = Sql("tsql", {"Spot": "geography"})
        self.assertEqual(tsql.select("s", "t", ["Spot"], [], None)[0], "SELECT [Spot].STAsBinary(), [Spot].STSrid FROM [s].[t]")
        [(_, (insert, params))] = tsql.insert("s", "t", ["Spot"], [(Spatial(b"", 4326),)], None, None)
        self.assertIn("geography::STGeomFromWKB(%s, %s)", insert)
        self.assertEqual(params, (bytearray(b""), 4326))
        self.assertEqual(canonical(Spatial(b"", 0), False, None), "g0:0102")

    def test_which_spatial_columns_can_be_copied(self):
        self.assertIsNone(spatial_problem("point", "geometry"))
        self.assertIsNone(spatial_problem("geography", "geography"))
        self.assertIsNone(spatial_problem("int", "int"))
        self.assertIn("only be copied into GEOGRAPHY", spatial_problem("geography", "geometry"))
        self.assertIn("cannot go into", spatial_problem("geometry", "varbinary"))

    def test_a_column_is_reported_once(self):
        plan = TablePlan("k", "s", "t", "s", "t")
        transfer._map_columns(plan, draft(columns=(ColumnDraft("c1", "id", "int"), ColumnDraft("c2", "kind", "sql_variant"))),
                              draft(columns=(ColumnDraft("c1", "id", "int"), ColumnDraft("c2", "kind", "sql_variant"))), None)
        self.assertEqual(plan.errors, ["kind: SQL_VARIANT values cannot be copied by the wizard. Exclude the table, or remove the column from the target."])


class JournalTests(unittest.TestCase):
    def records(self):
        start = {"type": "start", "kind": "transfer", "executionId": "e", "projectId": "p", "fingerprint": "f", "options": {}, "at": "t0",
                 "tables": [{"key": "a", "label": "s.a", "estimatedRows": 10}, {"key": "b", "label": "s.b", "estimatedRows": None}],
                 "items": [{"id": "foreign-keys:a", "key": "a", "phase": "foreign-keys", "label": "s.a", "statements": ["ALTER ..."]}]}
        return [start,
                {"type": "table", "table": "a", "status": "started", "at": "t1"},
                {"type": "batch-start", "table": "a", "seq": 1, "rows": 5, "lastKey": encode_key((5,)), "at": "t2"},
                {"type": "batch", "table": "a", "seq": 1, "rows": 5, "bytes": 100, "lastKey": encode_key((5,)), "at": "t3"},
                {"type": "batch-start", "table": "a", "seq": 2, "rows": 5, "lastKey": encode_key((10,)), "at": "t4"},
                {"type": "table", "table": "b", "status": "started", "at": "t5"},
                {"type": "batch-start", "table": "b", "seq": 1, "rows": 3, "lastKey": None, "at": "t6"},
                {"type": "batch", "table": "b", "seq": 1, "rows": 3, "bytes": 30, "lastKey": None, "at": "t7"},
                {"type": "table", "table": "b", "status": "succeeded", "rowsRead": 3, "at": "t8"},
                {"type": "end", "status": "interrupted", "at": "t9"}]

    def test_interrupted_transfers_resume_from_committed_batches(self):
        state = resume_state(self.records())
        self.assertEqual(state.completed, {"b"})
        self.assertEqual(state.checkpoints["a"], (5,))
        self.assertEqual(decode_key(state.uncertain["a"]["lastKey"]), (10,))  # journaled, commit unknown
        self.assertEqual(state.started, {"a", "b"})

    def test_summaries(self):
        summary = summarize_transfer(self.records())
        tables = {table["key"]: table for table in summary["tables"]}
        self.assertEqual(summary["status"], "interrupted")
        self.assertEqual((tables["a"]["rows"], tables["a"]["status"], tables["a"]["uncertain"]), (5, "interrupted", 5))
        self.assertEqual((tables["b"]["rows"], tables["b"]["status"]), (3, "succeeded"))
        self.assertEqual(summary["items"][0]["status"], "not-run")
        self.assertEqual(summary["rows"], 8)


class TransferApiTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.session = Mock(session_id="s")
        sessions = Mock()
        sessions.get.side_effect = lambda session_id: self.session if session_id in ("src", "tgt") else None
        self.store = ExecutionStore(Path(self.folder.name) / "executions")
        self.runner = JobRunner(1)
        app = FastAPI()
        app.include_router(create_migrations_router(ProjectStore(Path(self.folder.name)), sessions, self.runner, load_plugins(), self.store))
        self.client = TestClient(app)

    def tearDown(self):
        self.runner.shutdown()
        self.folder.cleanup()

    def body(self, **extra):
        return {"key": "k", "projectId": "p", "sourceSessionId": "src", "targetSessionId": "tgt",
                "expected": {"source": {"instance": "a"}, "target": {"instance": "b"}},
                "tables": [{"key": "t", "source": {"schema": "s", "name": "t"}, "target": {"schema": "s", "name": "t"}}],
                "approvedFingerprint": "f" * 64, "options": {}, **extra}

    def test_refusals(self):
        truncate = self.client.post("/api/migrations/transfers", json=self.body(options={"existingRows": "truncate"}))
        self.assertEqual(truncate.status_code, 409)
        self.assertIn("must be confirmed", truncate.json()["detail"])
        self.assertEqual(self.client.post("/api/migrations/transfers", json=self.body(resumeOf=str(uuid.uuid4()))).status_code, 404)
        other = str(uuid.uuid4())
        self.store.append(other, {"type": "start", "kind": "create", "fingerprint": "f" * 64})
        self.store.append(other, {"type": "end", "status": "failed"})
        self.assertEqual(self.client.post("/api/migrations/transfers", json=self.body(resumeOf=other)).status_code, 409)
        self.assertEqual(self.client.post("/api/migrations/transfers", json=self.body(sourceSessionId="gone")).status_code, 404)
        self.assertEqual(self.client.post("/api/migrations/transfers", json=self.body(options={"batchRows": 0})).status_code, 422)


if __name__ == "__main__":
    unittest.main()
