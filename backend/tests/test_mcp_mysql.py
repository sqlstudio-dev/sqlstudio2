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

"""MySQL and MariaDB engines of the assistant database tools without a server: grants, statements, errors, cleanup, no draining."""

import io
import itertools
import unittest
from contextlib import redirect_stderr
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pymysql
from pymysql.constants import CLIENT, SERVER_STATUS

from app.database.connection_store import ConnectionStore
from app.mcp_db.engine import McpEngine
from app.mcp_db.cancel import CancelToken
from app.mcp_db.errors import McpToolError
from app.mcp_db.grants import Role, Target, UnreadableGrantError, parse_grant, parse_role_list, unsafe_privileges
from app.mcp_db.limits import SCHEMA_OBJECTS, QueryLimits
from app.mcp_db.mysql import MariaDbEngine, MySqlEngine, leading_keywords
from app.mcp_db.service import McpDatabaseService, default_engines
from app.plugins.loader import PluginRegistry, load_plugins
from tests.test_mcp_database import HOST, PROFILE_ID, PASSWORD, USER, DATABASE, FakePlugin, ServiceCase, StoreCase, profile

PASSWORD_HASH = "*D821809F681A40A6E379B50D0463EFAE20BDD122"


def unsafe(*lines: str) -> list[str]:
    return unsafe_privileges(line for line in (parse_grant(text) for text in lines) if line is not None)


class GrantParsingTest(unittest.TestCase):
    def test_read_only_user_grant_with_escaped_database_name(self) -> None:
        self.assertEqual(unsafe(r"GRANT SELECT ON `i21\_demo`.* TO `ai_reader`@`%`"), [])

    def test_read_only_grants_are_safe(self) -> None:
        self.assertEqual(unsafe("GRANT USAGE ON *.* TO `ro`@`%`", "GRANT SELECT ON `app`.* TO `ro`@`%`",
                                "GRANT SHOW DATABASES, REFERENCES, SHOW_ROUTINE, REPLICATION CLIENT ON *.* TO `ro`@`%`",
                                "GRANT SELECT, SHOW VIEW ON `mysql_app`.* TO `ro`@`%`", "GRANT SELECT ON `my\\_sql`.`t` TO `ro`@`%`",
                                "GRANT SELECT ON `app`.`mysql` TO `ro`@`%`", "GRANT SELECT ON `mysql2`.* TO `ro`@`%`", "GRANT SELECT ON `sys2`.* TO `ro`@`%`",
                                "GRANT SELECT (`id`, `name`) ON `app`.`t` TO `ro`@`%`", "GRANT SELECT ON `app`.`t` TO PUBLIC",
                                f"GRANT USAGE ON *.* TO `ro`@`%` IDENTIFIED BY PASSWORD '{PASSWORD_HASH}'",
                                "GRANT `reader` TO `ro`@`%`", "GRANT `r1`@`%`,`r2`@`%` TO `ro`@`%`",
                                "SET DEFAULT ROLE `reader` FOR `ro`@`%`", "REVOKE INSERT ON `mysql`.* FROM `ro`@`%`"), [])

    def test_every_write_or_unknown_privilege_is_unsafe(self) -> None:
        for privilege in ("INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "INDEX", "CREATE ROUTINE", "ALTER ROUTINE", "EXECUTE",
                          "FILE", "SUPER", "EVENT", "TRIGGER", "CREATE TEMPORARY TABLES", "LOCK TABLES", "ALL PRIVILEGES", "PROXY",
                          "SYSTEM_VARIABLES_ADMIN", "CREATE VIEW", "RELOAD", "SHUTDOWN", "CREATE USER", "SOMETHING_NEW"):
            with self.subTest(privilege=privilege):
                self.assertEqual(unsafe(f"GRANT SELECT, {privilege} ON `app`.* TO `u`@`%`"), [privilege])
        self.assertEqual(unsafe("GRANT INSERT (`a`), UPDATE (`b`) ON `app`.`t` TO `u`@`%`"), ["INSERT", "UPDATE"])
        self.assertEqual(unsafe("GRANT EXECUTE ON PROCEDURE `app`.`p` TO `u`@`%`"), ["EXECUTE"])
        self.assertEqual(unsafe("GRANT PROXY ON ''@'' TO `u`@`%`"), ["PROXY"])

    def test_process_is_not_a_read_only_privilege(self) -> None:
        self.assertEqual(unsafe("GRANT PROCESS ON *.* TO `ro`@`%`"), ["PROCESS"])

    def test_reading_every_database_or_the_credential_schema_is_unsafe(self) -> None:
        self.assertEqual(unsafe("GRANT SELECT ON *.* TO `ro`@`%`"), ["SELECT ON *.*"])
        self.assertEqual(unsafe("GRANT SHOW VIEW, SELECT ON *.* TO `ro`@`%`"), ["SELECT ON *.*", "SHOW VIEW ON *.*"])
        self.assertEqual(unsafe("GRANT SELECT ON `mysql`.* TO `ro`@`%`"), ["SELECT ON the mysql schema"])
        self.assertEqual(unsafe("GRANT SELECT ON `mysql`.`user` TO `ro`@`%`"), ["SELECT ON the mysql schema"])
        self.assertEqual(unsafe("GRANT SELECT (`authentication_string`) ON `mysql`.`user` TO `ro`@`%`"), ["SELECT ON the mysql schema"])
        self.assertEqual(unsafe("GRANT SHOW VIEW ON `MySQL`.* TO `ro`@`%`"), ["SHOW VIEW ON the mysql schema"])
        # a schema grant is a pattern: these names include `mysql`
        for pattern in ("my%", "%sql", "%", "mysq_", "m_s_l", "mysql%"):
            with self.subTest(pattern=pattern):
                self.assertEqual(unsafe(f"GRANT SELECT ON `{pattern}`.* TO `ro`@`%`"), ["SELECT ON the mysql schema"])
        self.assertEqual(unsafe("GRANT SELECT ON `performance_schema`.* TO `ro`@`%`"), ["SELECT ON the performance_schema schema"])
        self.assertEqual(unsafe("GRANT SELECT ON `performance_schema`.`events_statements_history` TO `ro`@`%`"), ["SELECT ON the performance_schema schema"])
        self.assertEqual(unsafe("GRANT SHOW VIEW ON `sys`.* TO `ro`@`%`"), ["SHOW VIEW ON the sys schema"])
        self.assertEqual(unsafe("GRANT SELECT ON `SYS`.`session` TO `ro`@`%`"), ["SELECT ON the sys schema"])
        for pattern in ("perf%", "performance\\_schema", "s_s", "sy%"):
            with self.subTest(pattern=pattern):
                self.assertEqual(len(unsafe(f"GRANT SELECT ON `{pattern}`.* TO `ro`@`%`")), 1)
        self.assertEqual(unsafe("GRANT SELECT ON `system`.* TO `ro`@`%`", "GRANT SELECT ON `performance`.* TO `ro`@`%`"), [])
        self.assertEqual(unsafe("GRANT SELECT ON *.* TO `ro`@`%` IDENTIFIED BY PASSWORD '*D821809F681A40A6E379B50D0463EFAE20BDD122'"),
                         ["SELECT ON *.*"])
        self.assertEqual(unsafe("GRANT SELECT ON `app`.* TO `ro`@`%`", "GRANT SELECT ON `mysql`.`user` TO `ro`@`%`"), ["SELECT ON the mysql schema"])

    def test_schema_wildcards_apply_only_to_database_grants(self) -> None:
        for schema in ("s_s", "sy%"):
            with self.subTest(schema=schema):
                self.assertEqual(unsafe(f"GRANT SELECT ON `{schema}`.* TO `ro`"), ["SELECT ON the sys schema"])
                self.assertEqual(unsafe(f"GRANT SELECT ON `{schema}`.`t` TO `ro`"), [])
                self.assertEqual(unsafe(f"GRANT SELECT (`a`) ON `{schema}`.`t` TO `ro`"), [])

    def test_a_target_this_module_cannot_read_is_an_error_when_a_read_privilege_depends_on_it(self) -> None:
        for line in ("GRANT SELECT ON `app` TO `u`@`%`", "GRANT SELECT ON app.t TO `u`@`%`", "GRANT SELECT ON *.`t`.x TO `u`@`%`", "GRANT SELECT ON  TO `u`"):
            with self.subTest(line=line), self.assertRaises(UnreadableGrantError):
                parse_grant(line)
        self.assertEqual(parse_grant("GRANT SELECT ON TABLE `a``b`.`c` TO `u`").target, Target("a`b", "c"))
        self.assertEqual(parse_grant("GRANT SELECT ON *.* TO `u`").target, Target(None, None))

    def test_the_grant_option_is_unsafe(self) -> None:
        self.assertEqual(unsafe("GRANT SELECT ON `app`.* TO `u`@`%` WITH GRANT OPTION"), ["GRANT OPTION"])
        self.assertEqual(unsafe("GRANT SELECT ON `app`.* TO `u`@`%` WITH GRANT OPTION MAX_USER_CONNECTIONS 5"), ["GRANT OPTION"])

    def test_names_cannot_hide_a_privilege_or_fake_a_keyword(self) -> None:
        # The table is called "x` TO `y" and a column "ON": neither may end the privilege list early or add a privilege.
        self.assertEqual(unsafe("GRANT SELECT (`ON`, `a, INSERT`) ON `app`.`ON TO` TO `u`@`%`"), [])
        self.assertEqual(unsafe("GRANT SELECT, INSERT ON `app`.`a`` ON ``` TO `u`@`%`"), ["INSERT"])
        self.assertEqual(unsafe("GRANT SELECT ON `app`.`INSERT` TO `u`@`%`"), [])
        self.assertEqual(unsafe("GRANT SELECT ON `app`.* TO `WITH GRANT OPTION`@`%`"), [])

    def test_roles_are_read_from_role_grant_lines(self) -> None:
        self.assertEqual(parse_grant("GRANT `r1`@`%`,`we``ird`@`h` TO `u`@`%`").roles, (Role("r1", "%"), Role("we`ird", "h")))
        self.assertEqual(parse_grant("GRANT `reader` TO `u`@`%`").roles, (Role("reader"),))
        self.assertEqual(Role("we`ird", "h").quoted(), "`we``ird`@`h`")
        self.assertEqual(parse_role_list(""), [])
        self.assertEqual(parse_role_list("`a`@`%`,b@localhost,c"), [Role("a", "%"), Role("b", "localhost"), Role("c")])

    def test_what_cannot_be_read_is_an_error_never_a_pass(self) -> None:
        for line in ("", "SHOW TABLES", "GRANT", "GRANT SELECT", "GRANT SELECT ON `a`.* `u`", "GRANT SELECT ON `a`.* TO `u`@`%",
                     "GRANT SELECT (a ON `a`.* TO `u`", "GRANT , ON *.* TO `u`", "GRANT x TO `u`@`%`", "GRANT SELECT ON *.* TO u)"):
            with self.subTest(line=line), self.assertRaises(UnreadableGrantError):
                parse_grant(line)
        with self.assertRaises(UnreadableGrantError):
            parse_role_list("`a`,,")


class ScriptedCursor:
    def __init__(self, connection: "ScriptedConnection") -> None:
        self.connection: Any = connection
        self._owner = connection
        self.description: Any = None
        self._rows: Any = iter(())
        self.closed = False
        self.taken = 0

    def execute(self, sql: str, args: Any = None) -> int:
        self._owner.statements.append((sql, args))
        self.description, rows = self._owner.respond(sql, args)
        self._rows = iter(rows)
        return 0

    def fetchmany(self, size: int) -> list[Any]:
        batch = list(itertools.islice(self._rows, size))
        self.taken += len(batch)
        return batch

    def fetchall(self) -> list[Any]:
        return list(self._rows)

    def close(self) -> None:
        if self.connection is None:
            return
        self.closed = True
        self._owner.drained += sum(1 for _ in itertools.islice(self._rows, 10_000))  # what a real SSCursor does: read the rest
        self.connection = None


class ScriptedConnection:
    """A PyMySQL-shaped connection: answers by SQL prefix and records everything."""

    def __init__(self, responses: dict[str, Any] | None = None, flags: int = 0) -> None:
        self.responses = responses or {}
        self.statements: list[tuple[str, Any]] = []
        self.client_flag = flags
        self.server_status = 0
        self.drained = 0
        self.closed = False
        self.rolled_back = 0
        self._result: Any = None

    def respond(self, sql: str, args: Any) -> tuple[Any, list[Any]]:
        for prefix, response in self.responses.items():
            if sql.startswith(prefix):
                if isinstance(response, BaseException):
                    raise response
                if callable(response):
                    return response(sql, args)
                return (("g", 253),) if response else None, [(row,) if isinstance(row, str) else row for row in response]
        return None, []

    def cursor(self) -> ScriptedCursor:
        return ScriptedCursor(self)

    def rollback(self) -> None:
        self.rolled_back += 1

    def close(self) -> None:
        self.closed = True

    def sql(self) -> list[str]:
        return [sql for sql, _ in self.statements]


class AccountCheckTest(unittest.TestCase):
    def check(self, engine: MySqlEngine, responses: dict[str, Any]) -> tuple[str | None, str, ScriptedConnection]:
        connection = ScriptedConnection(responses)
        log = io.StringIO()
        message = None
        with redirect_stderr(log):
            try:
                engine.require_read_only_account(connection)
            except McpToolError as error:
                message = str(error)
                self.assertIsNone(error.__cause__)
        return message, log.getvalue(), connection

    RO = ["GRANT USAGE ON *.* TO `ro`@`%`", "GRANT SELECT ON `app`.* TO `ro`@`%`"]
    WRITER = "This connection's database user can modify data; share a read-only user to enable queries."

    def test_a_read_only_account_passes_without_further_queries_when_it_has_no_roles(self) -> None:
        message, _, connection = self.check(MySqlEngine(), {"SHOW GRANTS": self.RO, "SELECT @@GLOBAL.mandatory_roles": [""]})
        self.assertIsNone(message)
        self.assertEqual(connection.sql(), ["SHOW GRANTS", "SELECT @@GLOBAL.mandatory_roles"])

    def test_a_write_privilege_refuses_and_logs_only_privilege_names(self) -> None:
        with self.assertLogs("app.mcp_db.mysql") as captured:
            message, _, _ = self.check(MySqlEngine(), {"SHOW GRANTS": [*self.RO, "GRANT INSERT, UPDATE ON `app`.* TO `ro`@`%`"],
                                                    "SELECT @@GLOBAL.mandatory_roles": [""]})
        self.assertEqual(message, self.WRITER)
        self.assertEqual([record.getMessage() for record in captured.records],
                         ["Queries are disabled; the account has: INSERT, UPDATE."])

    def test_disallowed_privileges_do_not_imply_writes_or_log_unknown_server_text(self) -> None:
        for privilege, label in (("PROCESS", "PROCESS"), ("CUSTOM_DYNAMIC", "an unrecognized privilege")):
            with self.subTest(privilege=privilege), self.assertLogs("app.mcp_db.mysql") as logs:
                message, _, _ = self.check(MySqlEngine(), {"SHOW GRANTS": [*self.RO, f"GRANT {privilege} ON *.* TO `ro`"],
                                                           "SELECT @@GLOBAL.mandatory_roles": [""]})
                self.assertIn("privileges the assistant may not use", message)
                self.assertEqual(logs.records[0].getMessage(), f"Queries are disabled; the account has: {label}.")

    def test_mysql_roles_are_expanded_with_using_including_mandatory_roles(self) -> None:
        responses = {"SHOW GRANTS FOR CURRENT_USER() USING": [*self.RO, "GRANT DELETE ON `app`.* TO `ro`@`%`"],
                     "SHOW GRANTS": [*self.RO, "GRANT `r1`@`%`,`r2`@`%` TO `ro`@`%`"],
                     "SELECT @@GLOBAL.mandatory_roles": ["`m`@`%`"]}
        message, _, connection = self.check(MySqlEngine(), responses)
        self.assertEqual(message, self.WRITER)
        self.assertIn("SHOW GRANTS FOR CURRENT_USER() USING `r1`@`%`, `r2`@`%`, `m`@`%`", connection.sql())

    def test_a_role_that_cannot_be_expanded_refuses(self) -> None:
        responses = {"SHOW GRANTS FOR CURRENT_USER() USING": pymysql.err.OperationalError(3530, "x is not granted to y"),
                     "SHOW GRANTS": [*self.RO, "GRANT `r1`@`%` TO `ro`@`%`"], "SELECT @@GLOBAL.mandatory_roles": [""]}
        message, _, _ = self.check(MySqlEngine(), responses)
        self.assertIn("Cannot verify", message)

    def test_whatever_cannot_be_determined_refuses_and_never_logs_a_grant_line(self) -> None:
        secret = f"GRANT SELECT ON `app`.* TO `ro`@`%` IDENTIFIED BY PASSWORD '{PASSWORD_HASH}' ???("
        cases = {"unreadable line": {"SHOW GRANTS": [secret]}, "denied": {"SHOW GRANTS": pymysql.err.OperationalError(1227, "denied")},
                 "too many lines": {"SHOW GRANTS": ["GRANT SELECT ON `a`.* TO `u`"] * 2001}, "lost connection": {"SHOW GRANTS": OSError("x")}}
        for name, responses in cases.items():
            with self.subTest(name):
                message, log, _ = self.check(MySqlEngine(), {"SELECT @@GLOBAL.mandatory_roles": [""], **responses})
                self.assertIn("Cannot verify", message)
                self.assertNotIn(PASSWORD_HASH, message + log)

    def test_mariadb_reads_the_grants_without_a_role_then_activates_each_granted_role_and_restores_the_login_role(self) -> None:
        state = {"role": "default_role"}

        def set_role(sql: str, args: Any) -> tuple[Any, list[Any]]:
            state["role"] = sql.split("SET ROLE ")[1].strip("`") if "NONE" not in sql else ""
            return None, []

        def grants(sql: str, args: Any) -> tuple[Any, list[Any]]:
            rows = [*self.RO, "GRANT `writer` TO `ro`@`%`", "GRANT `default_role` TO `ro`@`%`"]
            if state["role"] == "default_role":  # an active role adds its own lines, including the roles granted to it
                rows += ["GRANT `nested` TO `default_role`", "GRANT SELECT ON `app`.* TO `default_role`"]
            if state["role"] == "writer":
                rows.append("GRANT INSERT ON `app`.* TO `writer`")
            return (("g", 253),), [(row,) for row in rows]

        responses = {"SHOW GRANTS": grants, "SELECT CURRENT_ROLE()": ["default_role"], "SET ROLE": set_role}
        message, _, connection = self.check(MariaDbEngine(), responses)
        self.assertEqual(message, self.WRITER)
        # SET ROLE NONE first: the nested role is not a role of the login, so it is never SET
        self.assertEqual(connection.sql(), ["SELECT CURRENT_ROLE()", "SET ROLE NONE", "SHOW GRANTS", "SET ROLE `writer`", "SHOW GRANTS",
                                            "SET ROLE `default_role`", "SHOW GRANTS", "SET ROLE `default_role`"])
        self.assertEqual(state["role"], "default_role")

    def test_mariadb_without_a_login_role_ends_with_none(self) -> None:
        responses = {"SHOW GRANTS": [*self.RO, "GRANT `reader` TO `ro`@`%`"], "SELECT CURRENT_ROLE()": [(None,)], "SET ROLE": []}
        message, _, connection = self.check(MariaDbEngine(), responses)
        self.assertIsNone(message)
        self.assertEqual(connection.sql(), ["SELECT CURRENT_ROLE()", "SHOW GRANTS", "SET ROLE `reader`", "SHOW GRANTS", "SET ROLE NONE"])

    def test_mariadb_without_roles_changes_nothing(self) -> None:
        message, _, connection = self.check(MariaDbEngine(), {"SHOW GRANTS": self.RO, "SELECT CURRENT_ROLE()": [(None,)]})
        self.assertIsNone(message)
        self.assertEqual(connection.sql(), ["SELECT CURRENT_ROLE()", "SHOW GRANTS"])

    def test_broad_reads_are_named_as_the_reason(self) -> None:
        for grant in ("GRANT SELECT ON *.* TO `ro`@`%`", "GRANT SELECT ON `mysql`.* TO `ro`@`%`", "GRANT SELECT ON `mysql`.`user` TO `ro`@`%`"):
            with self.subTest(grant=grant):
                with self.assertLogs("app.mcp_db.mysql") as captured:
                    message, _, _ = self.check(MySqlEngine(), {"SHOW GRANTS": [grant], "SELECT @@GLOBAL.mandatory_roles": [""]})
                self.assertIn("can read every database or a system schema", message)
                self.assertIn("SELECT ON", captured.records[0].getMessage())
                self.assertNotIn("`ro`", captured.records[0].getMessage())


class StatementAllowlistTest(unittest.TestCase):
    def test_leading_keywords(self) -> None:
        self.assertEqual(leading_keywords("  /* a */ -- b\n# c\n (( select 1 ))"), ["SELECT"])
        self.assertEqual(leading_keywords("explain\n  format=json select 1")[:1], ["EXPLAIN"])
        self.assertEqual(leading_keywords("/*My plan*/ EXPLAIN /*More*/ ANALYZE SELECT 1"), ["EXPLAIN", "ANALYZE"])
        for hidden in ("/*!50000 DELETE FROM t */ SELECT 1", "/*M!100000 DROP TABLE t */", "/*+ hint */ select 1", "", "   ", "(", "1 + 1"):
            self.assertEqual(leading_keywords(hidden), [], hidden)

    def test_only_reads_are_allowed(self) -> None:
        engine = MySqlEngine()
        for sql in ("select 1", "WITH c AS (SELECT 1) SELECT * FROM c", "VALUES ROW(1)", "TABLE t", "show tables", "DESCRIBE t", "desc t",
                    "EXPLAIN SELECT 1", "(SELECT 1) UNION (SELECT 2)", "-- note\nSELECT 1", "SELECT /*+ NO_ICP(t) */ 1", "EXPLAIN FORMAT=JSON SELECT 1",
                    "DESCRIBE analyze_me"):
            with self.subTest(sql=sql):
                engine.require_allowed_statement(sql)
        for sql in ("insert into t values (1)", "UPDATE t SET a = 1", "DELETE FROM t", "CALL p()", "SET @a = 1", "DO SLEEP(1)", "LOCK TABLES t READ",
                    "HANDLER t OPEN", "START TRANSACTION", "COMMIT", "EXPLAIN ANALYZE SELECT 1", "explain  analyze select 1", "ANALYZE SELECT 1",
                    "DESC ANALYZE SELECT 1", "describe analyze select 1", "DESCRIBE\n/* c */ ANALYZE FORMAT=TREE SELECT 1",
                    "EXPLAIN /*My plan*/ ANALYZE SELECT 1", "DESC /*My comment*/ ANALYZE SELECT 1",
                    "/*+ hint */ SELECT 1", "SELECTION", "  ", "USE other", "LOAD DATA INFILE 'x' INTO TABLE t", "GRANT SELECT ON *.* TO u",
                    "FLUSH TABLES", "KILL 1", "REPLACE INTO t VALUES (1)", "PREPARE s FROM 'DELETE FROM t'"):
            with self.subTest(sql=sql), self.assertRaises(McpToolError) as caught:
                engine.require_allowed_statement(sql)
            self.assertIn("starts with SELECT", str(caught.exception))

    def test_executable_comments_are_refused_anywhere(self) -> None:
        for sql in (
            "/*M!100000 SELECT 1 */",
            "/*!50000 DELETE FROM t */",
            "SELECT /*m!100000 1 */ 2",
            "SELECT /*!80000 '*/' */ 1 UNION SELECT /*+ MAX_EXECUTION_TIME(100000) */ 1",
            "WITH a AS (SELECT /*!80000 '*/' */ AS c) SELECT /*+ MAX_EXECUTION_TIME(100000) */ * FROM a",
            "EXPLAIN /*!50000 ANALYZE */ SELECT 1",
            "DESC /*M!100000 ANALYZE */ SELECT 1",
        ):
            for engine in (MySqlEngine(), MariaDbEngine()):
                with self.subTest(sql=sql, engine=engine), self.assertRaisesRegex(McpToolError, "Executable comments"):
                    engine.require_allowed_statement(sql)

    def test_double_quotes_and_optimizer_hints_are_refused_together(self) -> None:
        engine = MySqlEngine()
        engine.require_allowed_statement('SELECT "x"')
        for sql in (
            'SELECT "/*+ SET_VAR(foo=1) */"',
            'SELECT /*+ NO_ICP(t) */ "x"',
            r'WITH a AS (SELECT 1 AS "x\") SELECT /*+ MAX_EXECUTION_TIME(100000) */ * FROM a -- "',
        ):
            with self.subTest(sql=sql), self.assertRaisesRegex(McpToolError, "double quotes"):
                engine.require_allowed_statement(sql)

    def test_show_is_limited_to_what_describes_the_schema(self) -> None:
        for engine in (MySqlEngine(), MariaDbEngine()):
            for sql in ("SHOW TABLES", "show full tables from app", "SHOW COLUMNS FROM t", "SHOW FULL COLUMNS FROM t", "SHOW FIELDS FROM t",
                        "SHOW INDEX FROM t", "SHOW INDEXES FROM t", "SHOW KEYS FROM t", "SHOW CREATE TABLE t", "SHOW CREATE VIEW v",
                        "SHOW TABLE STATUS", "SHOW DATABASES LIKE 'a%'", "SHOW SCHEMAS", "/* c */ SHOW\n  TABLES", "SHOW TABLES;"):
                with self.subTest(sql=sql):
                    engine.require_allowed_statement(sql)
            for sql in ("SHOW GRANTS", "show grants for root@localhost", "SHOW GRANTS FOR CURRENT_USER()", "SHOW CREATE USER root", "SHOW CREATE USER CURRENT_USER()",
                        "SHOW PROCESSLIST", "SHOW FULL PROCESSLIST", "SHOW PRIVILEGES", "SHOW VARIABLES", "SHOW GLOBAL VARIABLES", "SHOW STATUS",
                        "SHOW BINLOG EVENTS", "SHOW MASTER STATUS", "SHOW REPLICA STATUS", "SHOW SLAVE STATUS", "SHOW ENGINE INNODB STATUS",
                        "SHOW CREATE EVENT e", "SHOW CREATE PROCEDURE p", "SHOW CREATE TRIGGER t", "SHOW CREATE", "SHOW FULL", "SHOW", "SHOW EXTENDED TABLES",
                        "SHOW TABLE", "SHOW TRIGGERS", "SHOW OPEN TABLES", "SHOW WARNINGS", "SHOW PLUGINS", "SHOW GRANTSX"):
                with self.subTest(sql=sql), self.assertRaises(McpToolError) as caught:
                    engine.require_allowed_statement(sql)
                self.assertIn("SHOW is limited to", str(caught.exception))

    def test_optimizer_hints_that_lift_the_time_limit_are_refused(self) -> None:
        engine = MySqlEngine()
        for sql in ("SELECT /*+ MAX_EXECUTION_TIME(100000) */ SLEEP(10)", "select /*+max_execution_time (5) */ 1", "SELECT /*+ NO_ICP(t) SET_VAR(foo=1) */ 1",
                    "SELECT 1 --\x01 '\nUNION SELECT /*+ SET_VAR(sort_buffer_size=16M) */ 1",
                    "SELECT 'x' UNION SELECT /*+ SET_VAR(foo=1) */ 1", "/* it's SQL */ SELECT /*+ MAX_EXECUTION_TIME(1) */ 1",
                    "SELECT 1 FROM (SELECT /*+ SET_VAR(sort_buffer_size = 16M) */ 2) d", "WITH c AS (SELECT 1) SELECT /*+\nMAX_EXECUTION_TIME(1)\n*/ * FROM c"):
            with self.subTest(sql=sql), self.assertRaises(McpToolError) as caught:
                engine.require_allowed_statement(sql)
            self.assertIn("MAX_EXECUTION_TIME", str(caught.exception))
        for sql in ("SELECT /*+ NO_ICP(t) */ 1", "SELECT 1 /* MAX_EXECUTION_TIME(5) */", "SELECT 'x' AS set_var_name",
                    "SELECT '/*+ MAX_EXECUTION_TIME(1) */'",
                    "SELECT 'it''s /*+ SET_VAR(foo=1) */'", r"SELECT 'it\'s /*+ SET_VAR(foo=1) */'",
                    "SELECT 1 AS `/*+ SET_VAR(foo=1) */`", "SELECT 1 -- /*+ SET_VAR(foo=1) */"):
            with self.subTest(sql=sql):
                engine.require_allowed_statement(sql)

    def test_mariadb_has_no_table_statement(self) -> None:
        MySqlEngine().require_allowed_statement("TABLE t")
        with self.assertRaises(McpToolError):
            MariaDbEngine().require_allowed_statement("TABLE t")


class ConnectTest(StoreCase):
    def connect(self, engine: MySqlEngine, plugin_id: str, limits: QueryLimits, flags: int = 0, **extra: object) -> tuple[Any, dict[str, Any], ScriptedConnection]:
        plugin = load_plugins(only={f"{plugin_id}_connector.py"}).for_type(plugin_id)
        connection = ScriptedConnection(flags=flags)
        captured: dict[str, Any] = {}

        def fake_connect(*args: Any, **kwargs: Any) -> ScriptedConnection:
            captured["args"], captured["kwargs"] = args, kwargs
            return connection

        self.write(profile(type=plugin_id, port=3306, **extra))
        loaded = ConnectionStore(self.path).load()[0]
        with patch.object(plugin, "connect", fake_connect), patch.object(plugin, "close", lambda c: setattr(c, "closed", True)):
            try:
                engine.connect(plugin, loaded, PASSWORD, limits)
            except RuntimeError as error:
                captured["error"] = error
        return plugin, captured, connection

    def test_mysql_session_is_read_only_and_time_limited(self) -> None:
        _, captured, connection = self.connect(MySqlEngine(), "mysql", QueryLimits(12.5, 20.2))
        self.assertEqual(captured["args"], (HOST, 3306, USER, PASSWORD, DATABASE))
        self.assertEqual(connection.sql(), ["SET SESSION TRANSACTION READ ONLY", "SET SESSION max_execution_time = 12500"])
        self.assertEqual((captured["kwargs"]["read_timeout"], captured["kwargs"]["write_timeout"]), (31, 31))
        self.assertFalse(connection.closed)

    def test_mariadb_uses_its_statement_time_limit(self) -> None:
        _, _, connection = self.connect(MariaDbEngine(), "mariadb", QueryLimits(12.5, 20))
        self.assertEqual(connection.sql(), ["SET SESSION TRANSACTION READ ONLY", "SET SESSION max_statement_time = 12.500"])

    def test_a_client_that_could_send_several_statements_or_local_files_is_refused_and_closed(self) -> None:
        for flag in (CLIENT.MULTI_STATEMENTS, CLIENT.LOCAL_FILES):
            with self.subTest(flag=flag):
                _, captured, connection = self.connect(MySqlEngine(), "mysql", QueryLimits(), flags=flag)
                self.assertIn("error", captured)
                self.assertTrue(connection.closed)
                self.assertEqual(connection.statements, [])

    def test_a_failed_session_setup_closes_the_connection(self) -> None:
        plugin = load_plugins(only={"mysql_connector.py"}).for_type("mysql")
        connection = ScriptedConnection({"SET SESSION max_execution_time": pymysql.err.OperationalError(1227, "denied")})
        self.write(profile(type="mysql"))
        loaded = ConnectionStore(self.path).load()[0]
        with patch.object(plugin, "connect", lambda *a, **k: connection), patch.object(plugin, "close", lambda c: setattr(c, "closed", True)):
            with self.assertRaises(pymysql.err.OperationalError):
                MySqlEngine().connect(plugin, loaded, PASSWORD, QueryLimits())
        self.assertTrue(connection.closed)


class RunQueryTest(unittest.TestCase):
    PLUGIN = load_plugins(only={"mysql_connector.py"}).for_type("mysql")
    GRANTS = {"SHOW GRANTS": ["GRANT SELECT ON `app`.* TO `ro`@`%`"], "SELECT @@GLOBAL.mandatory_roles": [""]}

    def connection(self, rows: Any, **responses: Any) -> ScriptedConnection:
        description = (("n", 3, None, None, None, None, None), ("s", 253, None, None, None, None, None))
        return ScriptedConnection({**self.GRANTS, "SELECT n": lambda sql, args: (description, rows), **responses})

    def test_the_statement_runs_in_a_read_only_transaction_after_the_account_check(self) -> None:
        connection = self.connection([(1, "a"), (2, "b")])
        result = MySqlEngine().run_query(self.PLUGIN, connection, "SELECT n, s FROM t", 10)
        self.assertEqual(connection.sql(), ["SHOW GRANTS", "SELECT @@GLOBAL.mandatory_roles", "START TRANSACTION READ ONLY", "SELECT n, s FROM t"])
        self.assertEqual((result["rows"], result["truncated"]), ([[1, "a"], [2, "b"]], False))
        self.assertEqual([c["name"] for c in result["columns"]], ["n", "s"])
        self.assertEqual(connection.drained, 0)

    def test_percent_signs_reach_the_server_untouched(self) -> None:
        connection = self.connection([], **{"SELECT 'a%s'": lambda sql, args: (None, [])})
        MySqlEngine().run_query(self.PLUGIN, connection, "SELECT 'a%s' LIKE 'x%'", 5)
        self.assertEqual(connection.statements[-1], ("SELECT 'a%s' LIKE 'x%'", None))

    def test_a_refused_statement_or_account_sends_nothing_to_the_database(self) -> None:
        connection = self.connection([(1, "a")])
        with self.assertRaises(McpToolError):
            MySqlEngine().run_query(self.PLUGIN, connection, "DELETE FROM t", 5)
        self.assertEqual(connection.statements, [])
        writer = self.connection([(1, "a")], **{"SHOW GRANTS": ["GRANT ALL PRIVILEGES ON *.* TO `u`@`%`"]})
        with redirect_stderr(io.StringIO()), self.assertRaisesRegex(McpToolError, "can modify data"):
            MySqlEngine().run_query(self.PLUGIN, writer, "SELECT n FROM t", 5)
        self.assertNotIn("START TRANSACTION READ ONLY", writer.sql())

    def test_no_backslash_escapes_keeps_a_real_hint_after_a_literal_visible(self) -> None:
        connection = self.connection([])
        connection.server_status = SERVER_STATUS.SERVER_STATUS_NO_BACKSLASH_ESCAPES
        with self.assertRaisesRegex(McpToolError, "MAX_EXECUTION_TIME"):
            MySqlEngine().run_query(self.PLUGIN, connection, r"SELECT '\' UNION SELECT /*+ MAX_EXECUTION_TIME(1) */ 1", 5)
        self.assertEqual(connection.statements, [])

    def test_a_cut_result_is_never_drained_not_even_when_the_cursor_is_released(self) -> None:
        engine = MySqlEngine()
        connection = self.connection(((n, "x") for n in itertools.count()))  # endless
        cursors: list[ScriptedCursor] = []
        original = connection.cursor
        connection.cursor = lambda: cursors.append(original()) or cursors[-1]  # type: ignore[method-assign]
        result = engine.run_query(self.PLUGIN, connection, "SELECT n, s FROM t", 7)
        self.assertEqual((result["row_count"], result["truncated_reason"]), (7, "rows"))
        query_cursor = cursors[-1]
        self.assertEqual(query_cursor.taken, 8)  # the rows wanted plus the one that proves the cut
        query_cursor.close()  # what garbage collection does to an SSCursor
        self.assertEqual((connection.drained, query_cursor.closed), (0, False))

    def test_a_failure_while_reading_does_not_drain_either(self) -> None:
        def rows() -> Any:
            yield (1, "a")
            raise pymysql.err.OperationalError(2013, "Lost connection")

        connection = self.connection(rows())
        cursors: list[ScriptedCursor] = []
        original = connection.cursor
        connection.cursor = lambda: cursors.append(original()) or cursors[-1]  # type: ignore[method-assign]
        with self.assertRaises(pymysql.err.OperationalError):
            MySqlEngine().run_query(self.PLUGIN, connection, "SELECT n, s FROM t", 5)
        cursors[-1].close()
        self.assertEqual(connection.drained, 0)

    def test_a_statement_without_a_result_set_gives_an_empty_result(self) -> None:
        connection = self.connection([], **{"SELECT 1": lambda sql, args: (None, [])})
        self.assertEqual(MySqlEngine().run_query(self.PLUGIN, connection, "SELECT 1", 5),
                         {"columns": [], "rows": [], "row_count": 0, "truncated": False})

    def test_the_account_check_can_be_switched_off_only_explicitly(self) -> None:
        connection = self.connection([(1, "a")], **{"SHOW GRANTS": ["GRANT ALL PRIVILEGES ON *.* TO `u`@`%`"]})
        MySqlEngine(require_read_only_account=False).run_query(self.PLUGIN, connection, "SELECT n, s FROM t", 5)
        self.assertNotIn("SHOW GRANTS", connection.sql())


class DefaultSchemaTest(unittest.TestCase):
    def test_the_schema_is_selected_by_the_driver_and_refusals_name_nothing(self) -> None:
        selected: list[str] = []
        MySqlEngine().use_schema(SimpleNamespace(select_db=selected.append), "odd`; DROP")
        self.assertEqual(selected, ["odd`; DROP"])  # a protocol command: never quoted into SQL
        for code in (1044, 1049, 1059, 1102):
            def refuse(schema: str, code: int = code) -> None:
                raise pymysql.err.OperationalError(code, f"Access denied for user 'SECRET' to database '{schema}'")

            with self.subTest(code=code), self.assertRaises(McpToolError) as caught:
                MariaDbEngine().use_schema(SimpleNamespace(select_db=refuse), "SECRET")
            self.assertIn("default schema cannot be used", str(caught.exception))
            self.assertNotIn("SECRET", str(caught.exception))


class FinishTest(unittest.TestCase):
    PLUGIN = load_plugins(only={"mysql_connector.py"}).for_type("mysql")

    def test_a_quiet_connection_is_rolled_back_and_closed(self) -> None:
        connection = ScriptedConnection()
        with patch.object(self.PLUGIN, "close", lambda c: setattr(c, "closed", True)):
            MySqlEngine().finish(self.PLUGIN, connection)
        self.assertEqual((connection.rolled_back, connection.closed), (1, True))

    def test_an_unfinished_stream_is_closed_without_a_command_and_marked_so_it_is_never_read(self) -> None:
        connection = ScriptedConnection()
        connection._result = SimpleNamespace(unbuffered_active=True)
        with patch.object(self.PLUGIN, "close", lambda c: setattr(c, "closed", True)):
            MySqlEngine().finish(self.PLUGIN, connection)
        self.assertEqual((connection.rolled_back, connection.closed, connection._result.unbuffered_active), (0, True, False))

    def test_a_broken_session_still_closes(self) -> None:
        connection = ScriptedConnection()
        connection.rollback = lambda: (_ for _ in ()).throw(pymysql.err.OperationalError(2013, "gone"))  # type: ignore[method-assign]
        with patch.object(self.PLUGIN, "close", lambda c: setattr(c, "closed", True)):
            MySqlEngine().finish(self.PLUGIN, connection)
        self.assertTrue(connection.closed)


class InspectTest(unittest.TestCase):
    def test_tables_exclude_system_schemas_by_bound_parameters_and_report_truncation(self) -> None:
        rows = [("app", f"t{n}", "BASE TABLE") for n in range(SCHEMA_OBJECTS)] + [("other", "v", "VIEW")]
        connection = ScriptedConnection({"SELECT TABLE_SCHEMA": lambda sql, args: (None, rows)})
        result = MySqlEngine().inspect_schema(connection, None, None)
        sql, args = connection.statements[0]
        self.assertNotIn("other", sql)
        self.assertEqual(args, (None, None, "mysql", "sys", "information_schema", "performance_schema", SCHEMA_OBJECTS + 1))
        self.assertEqual((result["truncated"], result["object_count"], [s["name"] for s in result["schemas"]]), (True, SCHEMA_OBJECTS, ["app"]))

    def test_kinds_are_normalised(self) -> None:
        rows = [("app", "t", "BASE TABLE"), ("app", "v", "VIEW"), ("app", "s", "SEQUENCE"), ("app", "h", "SYSTEM VERSIONED"), ("app", "x", "WEIRD")]
        connection = ScriptedConnection({"SELECT TABLE_SCHEMA": lambda sql, args: (None, rows)})
        tables = MySqlEngine().inspect_schema(connection, "app", None)["schemas"][0]["tables"]
        self.assertEqual([t["kind"] for t in tables], ["table", "view", "sequence", "table", "weird"])

    def test_columns_keep_the_key_order_and_names_are_bound(self) -> None:
        connection = ScriptedConnection({
            "SELECT TABLE_TYPE": lambda sql, args: (None, [("BASE TABLE",)]),
            "SELECT COLUMN_NAME, COLUMN_TYPE": lambda sql, args: (None, [("id", "int", "NO", None), ("n", "varchar(5)", "YES", "NULL")]),
            "SELECT COLUMN_NAME FROM": lambda sql, args: (None, [("id",)])})
        result = MariaDbEngine().inspect_schema(connection, "app", "t'; DROP TABLE t; --")
        self.assertEqual(result["columns"], [{"name": "id", "type": "int", "nullable": False, "default": None},
                                             {"name": "n", "type": "varchar(5)", "nullable": True, "default": None}])
        self.assertEqual(result["primary_key"], ["id"])
        for sql, args in connection.statements:
            self.assertNotIn("DROP", sql)
            self.assertIn("app", args)

    def test_mysql_keeps_the_default_it_reports(self) -> None:
        connection = ScriptedConnection({"SELECT TABLE_TYPE": lambda sql, args: (None, [("BASE TABLE",)]),
                                         "SELECT COLUMN_NAME, COLUMN_TYPE": lambda sql, args: (None, [("n", "varchar(5)", "YES", "NULL")]),
                                         "SELECT COLUMN_NAME FROM": lambda sql, args: (None, [])})
        self.assertEqual(MySqlEngine().inspect_schema(connection, "app", "t")["columns"][0]["default"], "NULL")

    def test_a_missing_table_and_a_table_without_schema_are_clear_errors(self) -> None:
        connection = ScriptedConnection()
        with self.assertRaisesRegex(McpToolError, "not found"):
            MySqlEngine().inspect_schema(connection, "app", "nope")
        with self.assertRaisesRegex(McpToolError, "schema together with table"):
            MySqlEngine().inspect_schema(connection, None, "t")


class ErrorMessageTest(ServiceCase):
    LEAKS = (HOST, "10.1.2.3", USER, DATABASE, PASSWORD, "Access denied")

    def fail(self, error: BaseException) -> tuple[str, str]:
        class Plugin(FakePlugin):
            id = "mysql"
            name = "MySQL"
            aliases = ()

            def connect(self, *args: Any, **kwargs: Any) -> Any:
                raise error

        service = McpDatabaseService(self.write(profile(type="mysql")), engines={"mysql": MySqlEngine()}, plugins=PluginRegistry([Plugin()]),
                                     password_source=lambda mcp_id: PASSWORD)
        log = io.StringIO()
        with redirect_stderr(log), self.assertRaises(McpToolError) as caught:
            service.run_query(PROFILE_ID, "select 1")
        self.assertIsNone(caught.exception.__cause__)
        self.assertTrue(caught.exception.__suppress_context__)
        return str(caught.exception), log.getvalue()

    def test_connection_failures_are_generic_and_the_log_has_only_class_and_code(self) -> None:
        raw = f"Access denied for user '{USER}'@'10.1.2.3' (using password: YES) to {HOST} database '{DATABASE}' {PASSWORD}"
        for error in (pymysql.err.OperationalError(1045, raw), pymysql.err.OperationalError(2003, f"Can't connect to MySQL server on '{HOST}'"),
                      pymysql.err.OperationalError(1049, f"Unknown database '{DATABASE}'"), pymysql.err.InterfaceError(0, raw),
                      RuntimeError(raw), OSError(raw)):
            with self.subTest(error=repr(error)[:40]):
                message, log = self.fail(error)
                for leaked in self.LEAKS:
                    self.assertNotIn(leaked, message)
                    self.assertNotIn(leaked, log)
                self.assertEqual(len(log.splitlines()), 1)
        self.assertIn("OperationalError, 1045", self.fail(pymysql.err.OperationalError(1045, raw))[1])
        self.assertIn("RuntimeError, None", self.fail(RuntimeError(raw))[1])

    def test_the_syntax_error_hint_lists_the_keywords_of_the_engine(self) -> None:
        syntax = pymysql.err.ProgrammingError(1064, "You have an error in your SQL syntax near 'x'")
        limits = QueryLimits(30, 35)
        mysql = str(MySqlEngine().translate_error(syntax, None, limits))
        mariadb = str(MariaDbEngine().translate_error(syntax, None, limits))
        self.assertIn("SELECT, WITH, VALUES, TABLE, SHOW, DESCRIBE, DESC or EXPLAIN", mysql)
        self.assertIn("SELECT, WITH, VALUES, SHOW, DESCRIBE, DESC or EXPLAIN", mariadb)
        self.assertNotIn("TABLE,", mariadb)

    def test_driver_failure_kinds_map_to_short_messages(self) -> None:
        engine, limits = MySqlEngine(), QueryLimits(30, 35)
        error = pymysql.err.OperationalError
        cases = [
            (error(3024, "Query execution was interrupted, maximum statement execution time exceeded"), None, "time limit of 30 s"),
            (error(1969, "Query execution was interrupted (max_statement_time exceeded)"), None, "time limit of 30 s"),
            (error(1317, "Query execution was interrupted"), "timeout", "time limit of 35 s"),
            (error(2013, "Lost connection"), "client", "was cancelled"),
            (error(1792, "Cannot execute statement in a READ ONLY transaction."), None, "read-only"),
            (error(1142, f"INSERT command denied to user '{USER}'@'{HOST}' for table 't'"), None, "not allowed"),
            (error(1227, "Access denied; you need the FILE privilege"), None, "not allowed"),
            (pymysql.err.ProgrammingError(1146, "Table 'app.nope' doesn't exist"), None, "(1146): Table 'app.nope' doesn't exist"),
            (pymysql.err.ProgrammingError(1064, "You have an error in your SQL syntax near 'x'"), None, "starts with SELECT"),
            (error(1205, "Lock wait timeout exceeded"), None, "The database request failed."),
            (error(1449, f"The user specified as a definer ('{USER}'@'{HOST}') does not exist"), None, "The database request failed."),
            (pymysql.err.InterfaceError(0, "x"), None, "Could not use the database"),
            (ValueError("x"), None, "The database request failed."),
        ]
        for failure, reason, expected in cases:
            with self.subTest(expected=expected):
                message = str(engine.translate_error(failure, reason, limits))
                self.assertIn(expected, message)
                for leaked in (USER, HOST):
                    self.assertNotIn(leaked, message)

    def test_sql_diagnostics_are_kept_short(self) -> None:
        message = str(MySqlEngine().translate_error(pymysql.err.ProgrammingError(1054, "Unknown column 'x' " + "!" * 500), None, QueryLimits()))
        self.assertIn("Unknown column 'x'", message)
        self.assertLess(len(message), 300)


class WiringTest(ServiceCase):
    def test_cancellation_during_setup_never_submits_user_sql(self) -> None:
        plugins = load_plugins(only={"mysql_connector.py"})
        plugin = plugins.for_type("mysql")
        engine = MySqlEngine()
        service = McpDatabaseService(self.write(profile(type="mysql")), plugins=plugins, engines={"mysql": engine},
                                     password_source=lambda _: "")
        for stage in ("select_db", "SHOW GRANTS", "START TRANSACTION"):
            token = CancelToken()

            def cancel(sql: str, args: Any) -> tuple[None, list[Any]]:
                token.request("client")
                return None, []

            connection = ScriptedConnection({"SHOW GRANTS": AccountCheckTest.RO, "SELECT @@GLOBAL.mandatory_roles": [""],
                                             stage: cancel})
            with (
                self.subTest(stage=stage),
                patch.object(engine, "connect", return_value=connection),
                patch.object(plugin, "cancel") as stop,
                patch.object(connection, "select_db", create=True, side_effect=lambda name: connection.respond("select_db", name)),
            ):
                with self.assertRaisesRegex(McpToolError, "cancelled"):
                    service.run_query(PROFILE_ID, "SELECT 1", token=token, default_schema="app")
                stop.assert_called_once()
                self.assertNotIn("SELECT 1", connection.sql())
                if stage == "select_db":
                    self.assertEqual(connection.sql(), [])
                self.assertEqual((connection.rolled_back, connection.closed), (1, True))

    def test_default_engines_use_the_registered_connector_for_mariadb(self) -> None:
        engines = default_engines()
        self.assertEqual(set(engines), {"postgresql", "mysql", "mariadb", "sqlite", "duckdb"})
        self.assertTrue(all(isinstance(engine, McpEngine) for engine in engines.values()))
        service = McpDatabaseService(self.write(profile(type="mariadb")), plugins=load_plugins(only={"mariadb_connector.py"}))
        engine, plugin = service._engine_for(ConnectionStore(self.path).load()[0])
        self.assertEqual((engine.engine_id, plugin.id), ("mariadb", "mariadb"))

    def test_a_result_that_arrives_after_a_cancel_is_discarded(self) -> None:
        # MySQL's SLEEP() returns 1 when the statement is killed; the call must still report the cancel.
        from tests.test_mcp_database import FakeEngine
        engine, plugin = FakeEngine(), FakePlugin()
        service = McpDatabaseService(self.write(profile()), engines={"postgresql": engine}, plugins=PluginRegistry([plugin]),
                                     password_source=lambda mcp_id: "", limits=QueryLimits(30, 0.2))
        engine.run_query = lambda *args: (plugin.cancelled.wait(5), {"rows": [[1]]})[1]  # type: ignore[method-assign]
        with self.assertRaisesRegex(McpToolError, "fake error \\(timeout\\)"):
            service.run_query(PROFILE_ID, "select 1")
        self.assertEqual(engine.finished, 1)


if __name__ == "__main__":
    unittest.main()
