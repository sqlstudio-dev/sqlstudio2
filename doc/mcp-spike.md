# MCP spike (issue #5)

Answers to the six spike questions plus what the prototype proves. Prototype: `backend/mcp_server.py`
(`python -I backend/mcp_server.py`, stdio, `list_connections` only) and `backend/tests/test_mcp_server.py`.

## Prototype findings

- `mcp` 2.3.0 installs next to `requirements.txt` unchanged (fastapi 0.168.1, starlette 1.10.0, pydantic 2.14.4, anyio 4.16.0).
  It is added to `backend/requirements.txt` as `mcp>=2.3,<3`, the file's range style.
- **API is v2, not v1**: `from mcp.server.mcpserver import MCPServer` (`mcp.server.fastmcp` raises on import). Clients use
  `mcp.Client(StdioServerParameters(...))`; tool results arrive as `result.structured_content`.
- **Names and ids never leak endpoints** (review finding): blank names default to "<engine> @ host" and XML-imported ids can embed
  `host:port`. The tool returns `mcpId`, a random per-grant id (`secrets.token_hex(8)`, 16 lowercase hex chars) that the app sets when it grants
  access, plus the label `mcpLabel`, set by the app when the user shares (default "<type> connection <n>"). The id is random, so it
  reveals nothing about the profile, and a re-grant gives a new id. Profiles without a valid `mcpId` are skipped (fail closed). Non-string
  labels read as "" (neutral label). The profile `name` is never returned.
- A tool returning `list[dict]` is sent as one text block per item, so `list_connections` returns `{"connections": [...]}`.
- `python -I` leaves the script directory off `sys.path`; `mcp_server.py` inserts `backend/` itself to import `app.*`.
  Importing `app.database.connection_store` is cheap (no driver is loaded), so the server can reuse the store.
- `ConnectionProfile.mcpAccess` (`"none"` | `"read"` | `"write"`) is backward compatible: absent or unknown values read as
  `"none"` (fail closed); `ConnectionStore.update()` keeps the stored value, so editing a profile can never widen sharing, and resets
  it (with `mcpLabel` and `mcpId`) to `"none"` when host, port, username, database, TLS or parameters (path options) change.
  Sharing needs its own explicit API/UI action. The file is re-read on every call, so revoking takes effect immediately.
- The server config is the same `ENDLESS_CONNECTIONS_FILE` / `default_connections_file()` the app uses.

## 1. Password source when the app is closed

Passwords are never stored today (`connection_store.py` module docstring, `ConnectionProfile.from_json` drops `password` options;
`api/sql.py` takes the password per `POST /api/sessions`).

| Option | Works headless | Security | Verdict |
|---|---|---|---|
| OS keychain via `keyring` | Windows Credential Manager, macOS Keychain yes; Linux needs a running Secret Service (GNOME Keyring/KWallet) and a D-Bus session, so not on headless/SSH/containers | Best at rest; the OS can gate access per app. Any process of the same user can still read an entry (macOS prompts, Windows does not) | **Recommended primary** |
| Env var in the MCP client config (`SQLSTUDIO_PASSWORD_<mcpId>`) | Yes, everywhere | Password sits in plaintext in the client config (`~/.claude.json`, `.cursor/mcp.json`) and is inherited by child processes | Fallback for Linux without keyring and CI |
| Password-less only (SQLite/DuckDB files, `.pgpass`, peer/trust auth) | Yes | No secret stored by us | Supported as-is; no work needed |

**Decision:** the OS keychain via `keyring` is the password source; an env var in the MCP client config is the fallback; password-less connections need neither.
- Writing: the app stores the password only when the user ticks "Allow AI agents to use this connection" (opt-in, so sharing is the
  moment a secret is persisted). The credential is bound to the connection's endpoint and identity (host, port, username, database,
  path option, TLS): changing any of them drops the grant (`ConnectionStore.update()` resets `mcpAccess`/`mcpLabel`/`mcpId`, prototype) and
  must delete the keyring entry, so the user re-approves. Entry: service `SQLStudio2`, account = the per-grant `mcpId` (not the profile id), so a host change or re-grant needs a new secret. Each grant is provisioned separately. Never written to `connection.json`.
- Reading: the server calls `keyring.get_password("SQLStudio2", mcpId)` per session open; if the backend is `keyring.backends.fail.Keyring`
  or raises `KeyringError`, it falls back to `SQLSTUDIO_PASSWORD_<mcpId>`, else connects without a password. On failure the error says
  "no stored password for connection <name>" without echoing any value.
- Passwords are held only in the opened connection's memory, never logged or returned.
- `keyring` 25.7.0: MIT, Requires-Python >=3.9, actively maintained (jaraco). Pure Python; `pip --dry-run` against the venv resolves
  cleanly and adds only `jaraco.classes`, `jaraco.context`, `jaraco.functools`, `more-itertools` (+ `SecretStorage`/`jeepney` on Linux,
  `pywin32-ctypes` on Windows). Added to `backend/requirements.txt` as `keyring>=25,<26`.
- Packaging check needed: PyInstaller-style bundles need the platform backend modules included explicitly.

## 2. Shared connection location and sharing policy

- Today `connection.json` lives next to the backend (`connection_store.py:80`, `parents[2] / "connection.json"`), which an installed app
  and a separately launched MCP server would not agree on. Move to the per-user folder (as PR #15's `user_data_dir()` does: `ENDLESS_DATA_DIR` override, else
  `%APPDATA%\SQLStudio2`, `~/Library/Application Support/SQLStudio2`, `$XDG_DATA_HOME/sqlstudio2` on Linux), keep `ENDLESS_CONNECTIONS_FILE`
  as an override, and let the MCP client config pass it explicitly. Do not import PR #15 code; resolve the folder through one small function
  that PR #15 can replace.
- The policy lives in the same file as a per-connection field (`mcpAccess`, done in the prototype): one source of truth, no second file
  to drift, revocation by deleting a connection also removes sharing. `STORE_VERSION` can stay 1 (additive field).
- Concurrency: `save()` already writes `*.tmp` + `os.replace`, which is atomic, so the server never sees a half-written file. Gaps:
  the in-process `RLock` does not cover two processes, and both app and server are read-modify-write only if the server writes. The server is
  **read-only on this file** (it must not call `touch()` or `save()`), so lost updates cannot come from it. The server re-reads per call
  (small file) so no watcher is needed. If a second writer ever appears, add an advisory lock (`msvcrt.locking` / `fcntl.flock` on a
  `.lock` sibling). The shared `*.tmp` name is racy for two writers; use `tempfile.NamedTemporaryFile(dir=...)` then.
- The app is the **only writer** of `mcpAccess`/`mcpLabel`; the server is read-only.
- **Review finding:** an app instance holding cached profiles can overwrite an external change (e.g. a revoked grant) on its next save.
  The real implementation must merge the on-disk policy fields under an advisory file lock before writing, or reject stale writes
  (version/etag in the file).
- A corrupt or partial file produces an empty list and one stderr line without file contents; one unparseable profile (e.g. port `1e999`)
  is skipped with one stderr line while the others are listed; a missing file is a normal first run: empty list, no log (all tested).

## 3. Read-only per engine

No plugin offers a read-only mode today. `is_read_only_statement` (base.py:109) is a leading-keyword check, useful only as an extra layer.
All pgwire/MySQL connections run with `autocommit=True`.

| Engine | Database-enforced option | What to add | User must configure | Remaining risks |
|---|---|---|---|---|
| PostgreSQL | Read-only DB role; connection option `options=-c default_transaction_read_only=on`; `BEGIN READ ONLY` per query | Pass `default_transaction_read_only=on` and `statement_timeout` in `connect` options for MCP sessions; execute inside an explicit `READ ONLY` transaction and roll back | A dedicated role with `SELECT` only (strongly advised) | `SET default_transaction_read_only=off` or `SET TRANSACTION READ WRITE` undoes the session setting, so it is **not** a security boundary. `COPY ... TO PROGRAM`/`FROM PROGRAM` and `pg_read_server_files` need superuser or `pg_execute_server_program`, so the RO role closes them. `dblink`/FDW, `SELECT` on volatile functions with side effects, `LO_*`, `pg_terminate_backend`, `LOCK TABLE`, advisory locks |
| MySQL/MariaDB | **Implemented.** No session mode is a boundary, so the boundary is the account: `run_query` is refused unless `SHOW GRANTS` (user and roles) holds only read privileges (allowlist, fail closed). Layers: `SET SESSION TRANSACTION READ ONLY`, `START TRANSACTION READ ONLY` per call, `max_execution_time` (MySQL) / `max_statement_time` (MariaDB), one statement (multi-statement and local-file client flags verified off), first-keyword allowlist | Probed live, MySQL 8.4 and MariaDB 11.8, same result on both: in a `READ ONLY` transaction INSERT/UPDATE/DELETE/REPLACE, all DDL (CREATE/DROP/ALTER/TRUNCATE, so no implicit commit), CREATE TEMPORARY TABLE, `SELECT … FOR UPDATE`, `LOCK TABLES … WRITE`, `CALL` of a procedure whose first write is not preceded by `COMMIT`, `PREPARE` of a write, GRANT/CREATE USER fail with 1792. **They do not fail:** `SET SESSION TRANSACTION READ WRITE`, `SET SESSION transaction_read_only=0`, `COMMIT`, `START TRANSACTION`, `HANDLER … OPEN`, `LOCK TABLES … READ`, `GET_LOCK`, `DO SLEEP()`, `SET @x`, `SAVEPOINT`, `EXPLAIN ANALYZE`, `ANALYZE TABLE` (MySQL: reports an error row only). **A `CALL` of a procedure that runs `COMMIT; SET SESSION TRANSACTION READ WRITE; START TRANSACTION; INSERT …` writes and persists on both servers**: the read-only transaction is not a boundary. `INTO OUTFILE/DUMPFILE` needs `FILE`, `LOAD DATA INFILE` is refused without it, `LOAD DATA LOCAL` is off in client and server. A user with only `SELECT` cannot do any of it: INSERT/UPDATE/DELETE/`CALL`/`LOCK TABLES`/`SELECT … FOR UPDATE`/`ANALYZE TABLE` give 1142/1370/1044. | A user with `GRANT SELECT` only (README has the statement) | `GET_LOCK` and `SLEEP` remain possible for a read-only user (bounded by the time limit and the closed connection); privileges of roles that are granted but not default count too (stricter than needed); MySQL partial revokes are ignored (stricter); `max_execution_time` covers `SELECT` only, other statements rely on the watchdog (`KILL QUERY`) |
| SQLite | **Implemented.** `sqlite3.connect("file:<path>?mode=ro", uri=True)` (path percent-encoded via `Path.as_uri()`) plus an authorizer that allows only SELECT/READ/RECURSIVE, harmless functions and a short list of catalog pragmas; `PRAGMA query_only=ON`, `setconfig` DEFENSIVE on / TRUSTED_SCHEMA off / load extension off, `setlimit` ATTACHED=0 and LENGTH=64 MB, progress handler for the time limit | `connect` builds the URI from the profile path (driver options of the profile are not used) | Nothing | Probed (SQLite 3.55, Python 3.12) in "SQLite and DuckDB tools" below. `mode=ro` alone is **not** enough: `PRAGMA query_only=OFF`, `writable_schema=1`, `BEGIN` and `ATTACH ':memory:'` succeed on it, and `VACUUM INTO '<file>'` **creates a file**. The authorizer stops all of them. A WAL database gets `-wal`/`-shm` sidecar files |
| DuckDB | **Implemented.** `duckdb.connect(path, read_only=True, config={enable_external_access: False, lock_configuration: True, autoinstall/autoload_known_extensions: False, memory_limit, max_temp_directory_size, allow_persistent_secrets: False, secret_directory: <file>.secrets})`; settings read back before any SQL; the SQL must parse (`duckdb.extract_statements`) to exactly one SELECT statement, or an EXPLAIN without ANALYZE of one SELECT (`duckdb.tokenize` finds the options and the explained statement, which is parsed again alone) | every saved option ignored (`read_only` forced; `threads` would make two profiles of one file clash) | Nothing | Probed (DuckDB 2.0.1): `read_only=True` alone lets COPY TO and INSTALL succeed (re-verified in the first spike), with the config they fail. A second process holding the file for writing blocks us with an IO error that quotes path, PID and user (mapped to a fixed message). Remains: the file path via `duckdb_databases()`, whole 2,048-row chunks in memory |
| ClickHouse | `readonly=1` setting on the session (`settings={"readonly": 1}`) | One setting in `connect` | RO user profile | `readonly=1` forbids changing the setting; use `readonly=2` only if settings must be tunable |

DuckDB: `duckdb_connector.py` already exposes `read_only` (~12, 25); the MCP path must force `read_only=True` even if the saved profile says
false, plus `enable_external_access=false` and `lock_configuration=true`.

Rules for the tool: one statement per call (parse with the engine, not by splitting on `;`), autocommit explicit, cursors closed in `finally`.
Write mode (`"write"`) is a separate opt-in per call and out of scope for the first release; keep the policy field but expose read tools only.

## 4. Limits and cancellation

`execute_sql` (`services/sql_executor.py`) fetches 256 rows at a time and **drains the whole result** to count it, keeping only `result_limit`
rows (default 1000). That protects memory but not time or bandwidth: `SELECT * FROM huge` still runs to completion. It also holds the session
lock for the whole run and builds JSON for the first rows with no byte budget.

For `run_query` add a bounded variant (a new function, leaving `execute_sql` for the editor):
- **PostgreSQL cursor:** psycopg's default client-side cursor buffers the whole result before `fetchmany`, so use a named server-side cursor
  inside the `READ ONLY` transaction.
- **ClickHouse:** `ClickHouseCursor.close` drains the remaining rows (`clickhouse_connector.py` ~158); on truncation disconnect instead of draining.
- **Rows:** `fetchmany` up to `max_rows + 1`; the extra row sets `truncated`. Then **stop**, do not drain; cancel the statement (below), or close and
  reopen the connection if the driver cannot cancel. Report `truncated: true` without a total.
- **Bytes:** sum the serialized size per row (`len(json.dumps(row))`) and stop at a byte budget (e.g. 256 KB), also truncating long cell values.
- **Time:** server-side limit first (`statement_timeout`, `max_execution_time`, `max_statement_time`, ClickHouse `max_execution_time`), plus a client
  watchdog thread that calls cancel after N seconds.
- Cancellation per driver (existing `plugin.cancel`):

| Driver | Cancel | Note |
|---|---|---|
| psycopg (PostgreSQL) | `connection.cancel_safe()` (pgwire.py:105) | Separate socket; works on a running statement |
| PyMySQL (MySQL/MariaDB) | `KILL QUERY` from a second connection (mysql_connector.py:449) | Needs the password in memory for the side channel; a user may always kill its own queries |
| SQLite | `Connection.interrupt()`; **wired** through `McpEngine.cancel_action` (the plugin is unchanged) | Thread safe (verified); a progress handler adds the statement time limit |
| DuckDB | `Connection.interrupt()`; **wired** the same way | Thread safe (verified, also while fetching); a timer adds the statement time limit; idle interrupts are harmless |
| ClickHouse | `clickhouse-driver` `cancel()` is not wired | Use `max_execution_time` instead |

Base `ConnectorPlugin.cancel` raises `UnsupportedCapabilityError`; the SQLite and DuckDB plugins still have no `cancel`, the MCP engines call `interrupt()` themselves (`McpEngine.cancel_action`), which leaves the editor untouched.

## 5. Reuse

Without FastAPI the server can use directly: `ConnectionStore` (done), `PluginRegistry`/`load_plugins` (`app/plugins/loader.py`),
`SqlSession.connect` (needs the password argument) and `plugin.describe_columns`, `error_details`, `cancel`; `cell_to_json` for typed cells.

What lives in FastAPI and must be extracted or avoided:
- `api/sql.py::create_session` mixes the HTTP mapping with the real work; `SessionManager.create` is already framework free and reusable. The
  manager calls `store.touch()` (a write); the server needs a read-only variant, so add a `touch: bool` flag or use `SqlSession.connect` directly.
- `execute_sql` is reusable but unbounded (section 4); write the bounded variant beside it and share the row-to-JSON code.
- `metadata_service.fetch_metadata` is reusable (takes a `SqlSession` and `MetadataRequest`) but depends on `plugin.schema_browser()`.
  **Gap:** only MySQL/MariaDB, SQL Server, Oracle and InfluxDB implement it; PostgreSQL (pgwire), SQLite and DuckDB do not, so `inspect_schema`
  needs `metadata()` for those three (`information_schema.columns`/`tables` for PostgreSQL and DuckDB, `sqlite_master` + `PRAGMA table_info` for SQLite),
  which is also what the editor's schema tree will want. Ids passed to catalog queries must be bound parameters or quoted via `pgwire.quote`.
- `api/connections.py` (`profile_from`, validation) is used only by the app and is not needed by the read-only server.

## 6. Relation to `backend/assistant_claude_mcp.py`

That file is a hand-written, loopback HTTP JSON-RPC endpoint (bearer secret, `Host` check, one pending tool call) that forwards **editor** tools
to a running app for one Claude Code conversation. The new server is a separate, long-lived stdio process that talks to databases and works without the app.
- Share: nothing at runtime. Optionally the tool-description wording and JSON schemas.
- Do not share: transport, auth model (loopback secret vs. stdio trust), lifetime, and the trust boundary (the editor endpoint acts on the user's open
  document; the new one touches databases). Keep them in separate modules. The internal endpoint could later move to the SDK, but that is out of scope.
- The SDK's `MCPServer` is the choice for the new server; this does not change the internal endpoint.

## Next steps

1. ~~Decide keychain + env fallback (section 1) and add `keyring`.~~ Done: `keyring` is a requirement; the app writes the entry and the server reads it
   (`mcp_secrets.resolve_password`: keychain, then `SQLSTUDIO_PASSWORD_<mcpId>`, then none).
2. Move `connection.json` to the per-user folder after PR #15 lands.
3. ~~Implement read-only `connect` for PostgreSQL, then bounded `run_query` and `inspect_schema` (plus PostgreSQL metadata).~~ Done, see "PostgreSQL tools" below.
   Also done: MySQL and MariaDB, see "MySQL and MariaDB tools" below, and SQLite and DuckDB, see "SQLite and DuckDB tools". Still open: ClickHouse (section 3 has the per-engine recipe).
4. ~~Add the per-connection sharing switch to the app (the only writer of `mcpAccess`).~~ Done, see below.
5. Verify the launch command on Windows and Linux and record one end-to-end run with an external MCP client in the pull request (issue #5, last criterion).

## PostgreSQL tools (`inspect_schema`, `run_query`)

Code: `backend/app/mcp_db/` (tools are registered in `backend/mcp_server.py`). Tests: `backend/tests/test_mcp_database.py` (no database) and
`backend/tests/test_mcp_postgres_live.py` (opt-in, `MCP_PG_LIVE_TEST=1`). User documentation: README, "MCP server (AI agents)".

- **Per-engine seam.** `engine.McpEngine` is the contract (`connect`, `inspect_schema`, `run_query`, `translate_error`, `finish`; plus the connection
  types and the one plugin file it needs). `service.McpDatabaseService` owns everything engine independent: grant check, password, watchdog, cancellation,
  cleanup, one connection per call. Another engine is one `McpEngine` subclass registered in `service.default_engines()`; an unregistered type answers
  `Not supported yet for <type> connections.` before any driver is imported (`load_plugins(only=...)` imports just the engine's plugin file).
  `results.collect_rows` (row and byte budget, cell cut, typed cells through `cell_to_json`) is shared.
- **Access.** `access.find_shared_profile` re-reads the store per call; unknown, unshared, malformed, duplicate ids all give `Unknown or unshared connection.`.
  The grant is checked before the arguments. The server never writes `connection.json` (no `touch`, no `SessionManager.create`).
- **Read-only (PostgreSQL).** Connection options `default_transaction_read_only=on`, `statement_timeout`, `application_name=sqlstudio2-mcp`; psycopg `read_only=True`
  (every transaction starts `BEGIN READ ONLY`); the user's SQL goes through a named server-side cursor (`DECLARE`), which takes one SELECT/VALUES-type statement, so a
  second statement, `COMMIT`, `SET TRANSACTION READ WRITE` or a data-modifying `WITH` is a database error (verified live). Always `ROLLBACK` and close. The session
  setting is not a boundary on its own; the documented SELECT-only role is the real one.
- **Bounds.** 200 rows default, 1000 cap, 256 KB of serialized rows, 4096-character cells, 30 s `statement_timeout`, watchdog at 35 s. `fetchmany(max_rows + 1)`
  in batches of at most 256; reading stops at the first row past a limit. One read-ahead batch is the most that is fetched beyond a byte cut.
- **Cancellation.** The tools are `async` and run the blocking driver code on a worker thread with `abandon_on_cancel=True`; on MCP cancellation the awaiting
  task is released at once and `CancelToken.request("client")` calls the plugin's `cancel` (`cancel_safe`, a separate socket). The worker's `finally` rolls back and
  closes. The SDK's own sync-tool offload is not cancellable, so a plain `def` tool would wait for the whole query. A client that disconnects (stdin EOF)
  cancels the in-flight calls the same way and the server exits (verified live: the session is gone, exit 0). The watchdog uses the same token.
- **Errors.** `McpToolError` (a `ToolError`, so the SDK returns `isError` with the message and logs without traceback). Driver messages quote host, user and
  database, so they are mapped by type: connection and driver failures, privileges, read-only violations and timeouts get fixed texts; only SQLSTATE classes 42, 22, 21, 0A
  and 25 (syntax, undefined names, data errors) keep PostgreSQL's primary message (cut at 200 characters), which describes the agent's own statement. stderr gets the
  exception class and SQLSTATE only, and the exception chain is suppressed (`from None`).
- **Metadata.** `inspect_schema` queries `pg_catalog` with bound parameters only. Relations are listed when the role has `SELECT` on the table or any column,
  as `information_schema` does, but materialized views and partitioned tables are included. System schemas are excluded unless named.
- **Wire size.** The SDK returns structured content and a text copy of it, so a maximal result costs about twice the 256 KB budget on the wire.

## MySQL and MariaDB tools

Code: `backend/app/mcp_db/mysql.py` (`MySqlEngine`, `MariaDbEngine`) and `grants.py` (pure `SHOW GRANTS` parsing), registered in `service.default_engines()`.
Tests: `backend/tests/test_mcp_mysql.py` (no database) and `backend/tests/test_mcp_mysql_live.py` (opt-in, `MCP_MYSQL_LIVE_TEST=1`; run against MySQL 8.4 and MariaDB 11.8).

- **Account check (the boundary).** `SHOW GRANTS` lines are tokenised with quotes and parenthesised column lists masked, so a table, column or role name cannot end the
  privilege list early. Every privilege outside a small allowlist (`SELECT`, `USAGE`, `SHOW VIEW`, `SHOW DATABASES`, `REFERENCES`, `SHOW_ROUTINE`, monitor
  privileges) and `GRANT OPTION` refuses; `PROCESS` is not on it (it shows other sessions' SQL). `GrantLine` keeps the `ON` target: `SELECT` or `SHOW VIEW` on `*.*`, on
  a `mysql`, `performance_schema` or `sys` schema pattern (`mysql`, `my%`, `%`; `%` and `_` are wildcards, case ignored) or on any table or column of it refuses, because `mysql.user` holds every account's
  password hash and the other two expose other sessions' statements (a global `SELECT` is the usual "read-only user" recipe; verified: it returned the root hashes on both servers). stderr gets fixed texts such as `SELECT ON *.*`; so does an unreadable line, a failed query, more than 2,000 lines or more than 50 roles. `CREATE TEMPORARY TABLES` and
  `LOCK TABLES` are refused on purpose: a read-only analyst does not need them, and an allowlist stays correct when a server adds privileges. MySQL: roles come from the
  role-grant lines (`GRANT r@h TO u`) plus `@@mandatory_roles`, expanded in one `SHOW GRANTS FOR CURRENT_USER() USING …` (nested roles are included; verified).
  MariaDB shows a role's privileges only while it is active and `SHOW GRANTS FOR role` needs access to `mysql`, so each directly granted role is activated with `SET ROLE`,
  its grants read, and the login's role restored (`SET ROLE DEFAULT` does not exist there). The first `SHOW GRANTS` runs after `SET ROLE NONE`: with a default role
  active, MariaDB also lists that role's nested roles, which the login cannot `SET` (error 1959), so the account would be refused for no reason. `PUBLIC` grants appear in MariaDB's `SHOW GRANTS` (verified). MariaDB's lines
  carry the password hash; the check never logs or returns a line (stderr gets privilege names only), and `run_query` cannot reach one either: `SHOW` is limited to an
  allowlist (`TABLES`, `FULL TABLES`, `COLUMNS`/`FIELDS`, `FULL COLUMNS`, `INDEX`/`INDEXES`/`KEYS`, `CREATE TABLE`, `CREATE VIEW`, `TABLE STATUS`, `DATABASES`/`SCHEMAS`), so
  `SHOW GRANTS` and `SHOW CREATE USER` (both print `IDENTIFIED BY PASSWORD '*…'` on MariaDB; probed) are refused on both engines. The live tests assert that no reply
  contains `PASSWORD '` or a 40-digit hex hash. `EXPLAIN`, `DESCRIBE` and `DESC` followed by `ANALYZE` are refused (they execute the statement), and so are the optimizer
  hints `MAX_EXECUTION_TIME(` and `SET_VAR(`, which can lift the server time limit up to the watchdog.
- **Session.** `connect` sets `SET SESSION TRANSACTION READ ONLY` and the time limit, `read_timeout`/`write_timeout` = watchdog + 10 s so a dead server cannot hold a worker
  forever, and checks the client flags. `run_query` starts `START TRANSACTION READ ONLY`, runs the statement on an `SSCursor` and reads with `collect_rows`.
- **No draining.** `SSCursor.close()` reads the rest of an unfinished result, and garbage collection runs it too (measured: a 25 million row cross join took 24 s to
  "stop" after 10 rows because the cursor was released). On a cut, an error or a cancel the cursor is detached from its connection (`cursor.connection = None`) and
  `finish` closes the connection without a command, then clears `unbuffered_active` so the result's `__del__` never reads the closed socket. The server notices the
  closed socket and ends the statement (live test: no session left). A quiet connection gets `ROLLBACK` before the close.
- **Cancel.** `plugin.cancel` is `KILL QUERY <thread>` over a second connection. A killed `SELECT SLEEP()` returns 1 instead of failing, so the service now discards any
  result that arrives after a cancel was requested and reports the cancel (all engines). Only a client or watchdog cancel is detected this way: a statement cut by the
  server's own limit (`max_execution_time`) can still return normally.
- **Errors.** Mapped by server error code: timeouts (3024, 1969), read-only (1792, 1290) and privilege errors (1044, 1142, 1227, 1370, …) get fixed texts because their
  messages quote the user and client host; connection-class codes (1045, 1049, 2003, 2013, …) give the generic connection message; a short allowlist of SQL errors (1064,
  1054, 1146, …) keeps the server's message (200 characters). stderr gets class name and error code.
- **inspect_schema.** `information_schema.TABLES/COLUMNS/KEY_COLUMN_USAGE` with bound parameters (PyMySQL escapes client side, and honours `NO_BACKSLASH_ESCAPES`);
  `information_schema` already hides what the account cannot read, including columns without a column grant (verified). MariaDB's `'NULL'` default of a nullable column is
  returned as null; other defaults are returned as the server reports them (MariaDB quotes string literals, MySQL does not).
- **Open.** Live-verify with a TLS-required account and with `NO_BACKSLASH_ESCAPES` in `sql_mode`; Amazon Aurora/Vitess-style proxies that do not support `SHOW GRANTS … USING`
  are refused (fail closed). The unit-test fake cursor mirrors `SSCursor.close()` draining; if PyMySQL changes this, the live "huge result" test is the safety net.

## SQLite and DuckDB tools

Code: `backend/app/mcp_db/sqlite.py` (`SqliteEngine`), `duckdb.py` (`DuckDbEngine`) and `files.py` (the profile's path to an existing file), registered in `service.default_engines()`.
Tests: `backend/tests/test_mcp_file_databases.py` (68 tests on temporary files, no services; a set shared by both engines plus engine specifics, and one stdio run).

- **Seam change.** `McpEngine.cancel_action(plugin, connection, profile, password)` returns what stops a running statement; the default is the old `plugin.cancel(...)`, so PostgreSQL and
  MySQL are unchanged. SQLite returns `connection.interrupt`; DuckDB wraps the connection in a small session (connection, statement timer, expiry flag) and returns its `interrupt`.
- **Boundary.** SQLite: open mode `mode=ro` plus the authorizer (`sqlite.authorize`, default deny). DuckDB: `read_only=True` plus `enable_external_access=false` plus
  `lock_configuration=true`, all given at `connect` (a later `SET` would fail on a second connection to the same file in one process, because DuckDB shares one instance per path and
  requires equal configuration). The statement check (DuckDB: parser, SELECT, or EXPLAIN of a SELECT without ANALYZE) is an extra layer; a test runs the DuckDB write attempts with that check lifted to show that the
  database refuses them itself.
- **Probes, SQLite 3.55 / Python 3.12 (all on a temporary file; `mode=ro` only unless noted).** Fail: INSERT/UPDATE/DELETE/CREATE/DROP/VACUUM/ANALYZE/`PRAGMA journal_mode=wal`/`PRAGMA user_version=3`
  ("attempt to write a readonly database"). **Succeed:** `PRAGMA query_only=off`, `PRAGMA writable_schema=1`, `BEGIN`, `REINDEX`, `CREATE TEMP TABLE`, `ATTACH ':memory:'`, and `VACUUM INTO '<path>'`, which
  writes a complete copy of the database to a new file (with `query_only=ON` it fails but still leaves an empty file). So `query_only` and the open mode alone are not the boundary. With the
  authorizer all of these are refused; `VACUUM INTO` reaches the authorizer as an `ATTACH` of the target (so no file is created; tested). `PRAGMA` as a table-valued function
  (`SELECT * FROM pragma_database_list`) goes through the same `SQLITE_PRAGMA` check (verified by logging every authorizer call). `SELECT fts3_tokenizer('simple')` ran unchecked; denied by the authorizer
  and by `DBCONFIG_ENABLE_FTS3_TOKENIZER`. `load_extension` fails ("not authorized"). `readfile`, `writefile`, `edit`, `zipfile`, `fileio`, `sqlite_dbpage` do not exist in this build (`pragma_function_list`,
  `pragma_module_list`; a test fails if a build adds them). `pragma_database_list` prints the absolute path: not on the pragma list. One statement per call: `Connection.execute` raises
  `ProgrammingError` for a second statement (no `sqlite_errorcode`, so it is told apart from SQL errors), a trailing `;` is fine. A missing file with `mode=ro` raises "unable to open database file" and is not
  created; a directory gives "disk I/O error"; junk gives "file is not a database" (all pre-checked or mapped to fixed messages). `randomblob(100000000)` fails with "string or blob too big" under the 64 MB limit. `trusted_schema=OFF`
  does not break views that call `random()`, `datetime('now')`, `json_extract` (checked). WAL: the first read-only open of a closed WAL database creates `-wal` and `-shm`; the main file's hash is unchanged.
  `Connection.interrupt()` from a `threading.Timer` stops a recursive CTE in 0.51 s for a 0.5 s timer; the progress handler (every 10,000 VM steps, returns non-zero after the deadline) stops a 12-way cross join in 0.50 s.
- **Probes, DuckDB 2.0.1.** With the config above on a read-only open: writes fail with "attached in read-only mode"; `ATTACH ':memory:'` fails ("Cannot launch in-memory database in read-only mode");
  `COPY … TO`, `EXPORT DATABASE`, `INSTALL`, `ATTACH '<file>'`, `CREATE SECRET`, `duckdb_secrets()`, `duckdb_extensions()`, `read_csv/read_text/read_blob/read_json/read_parquet/read_duckdb`, `glob`, a quoted
  file or https URL after `FROM`, and `sniff_csv` give `PermissionException` ("file system operations are disabled by configuration"; the messages quote the path or the home directory, so they are mapped to a fixed text);
  `LOAD` fails ("Loading external extensions is disabled"); `SET`, `RESET` and `PRAGMA threads=1` fail ("the configuration has been locked"); the table functions `enable_logging()`, `enable_profiling()`, `add_grammar_extension()`
  fail the same way. **Succeed:** `CREATE TEMP TABLE` (the temp catalog is in memory), `CHECKPOINT`, `VACUUM`, `ANALYZE`, `SELECT * FROM checkpoint()` and `truncate_duckdb_logs()` (all no-ops on the file) and `EXPLAIN ANALYZE` (now refused by the statement check, which also refuses the first group); `duckdb_secrets()` answers with no rows once `secret_directory` is fixed beside the file, and
  `current_setting('secret_directory')` otherwise shows `<home>/.duckdb/stored_secrets`. `SELECT 1; SELECT 2` runs both and returns the last result; `duckdb.extract_statements` counts the statements first
  (`SELECT 1;;` is one statement). Statement types: `WITH`, `VALUES`, `FROM x`, `DESCRIBE`, `SUMMARIZE`, `SHOW` are `SELECT`; `PRAGMA`, `CALL`, `SET`, `COPY`, `LOAD`, `ATTACH`, `EXPORT`, `VACUUM` have their own types. `interrupt()`
  from a timer stops `count(*) FROM range(10000000000)` in 0.51 s, also during `fetchmany`; an interrupt while idle does not affect the next query. `fetchmany` is lazy (`execute` returns at once for a 300-million-row query). A second program
  with the file open for writing: `IOException "Could not set lock on file "<path>": Conflicting lock is held in <python> (PID n) by user <name>"` (mapped to the fixed in-use message); read-only openers in two programs coexist (tested).
  Same-process connections to one file must use equal configuration (`ConnectionException` otherwise). **Remains:** `pragma database_list` and `duckdb_databases()` return the absolute path of the file (a test pins this down so the README stays true); `allowed_directories`
  lists the `<file>.tmp` spill folder. Memory: `SELECT repeat('x', 5000000) FROM range(2048)` peaked at about 1.6 GB RSS with the default, `memory_limit=1GB` and `512MB` alike (DuckDB builds whole 2,048-row chunks; the driver then cuts cells),
  so large cells are bounded only by the time limit; documented in the README with the `substr` advice.
- **Errors.** SQLite maps `sqlite_errorcode` (AUTH and READONLY, BUSY and LOCKED, NOMEM, NOTADB and CORRUPT, CANTOPEN and IOERR, INTERRUPT; plain ERROR keeps the message, 200 characters). DuckDB maps the exception class (`InterruptException`, `IOException` by text
  into in-use, not found, not a database, `PermissionException`, read-only text, `OutOfMemoryException`; parser, catalog, binder, conversion, type and similar keep the first line of the message). Paths never appear in an answer or on stderr (tests).
- **Result types.** SQLite gives no column types, so `columns[].type` is the storage class seen in the returned rows (`mixed` when it varies, `null` when all are NULL).
- **Open.** An end-to-end run on Windows (`Path.as_uri()` for drive and UNC paths, DuckDB's file lock semantics there). The `-wal`/`-shm` sidecars of a read-only WAL open are SQLite's behaviour; `immutable=1` would avoid them but is unsafe while a writer is active.

## Sharing switch (app side)

- `PUT /api/connections/{id}/mcp` with `{access: "none"|"read", label?, password?, expected}` grants or revokes sharing (`ConnectionStore.set_mcp_access`:
  a new random `mcpId` per grant, label trimmed to 120 chars, default label = first unused `<type> connection <n>`). `"write"` is rejected with 422;
  validation errors use a fixed message and never echo the request (it may hold the password). A read grant must carry `expected` (host, port, username,
  database, tls, parameters as the dialog showed them; compared for equality only, so no length limits); a mismatch returns 409 "The connection changed; reopen the dialog." and stores nothing.
  Grant, revoke, endpoint edit and delete run serialized under one per-store lock. A grant first stores the password in the system keychain
  (`app/database/mcp_secrets.py`, service `SQLStudio2`, account = `mcpId`), then saves the grant (a failed save removes the new entry), and only then
  deletes the previous entry. If the keychain is unusable (no, null or empty backend, or the write fails) the request fails with 503, nothing is stored and
  an existing grant is left as it was (the message then says "The previous grant is unchanged."; a first grant says "The connection was not shared."). The entry is also deleted on revoke, endpoint change and connection delete: the delete runs first and the secret is read only after a failed delete, to tell a missing entry (silent) from a refused one (warning, class name only).
- `GET /api/mcp/client-config` returns the `mcpServers` JSON to paste into an MCP client (interpreter, absolute path of `mcp_server.py`, `ENDLESS_CONNECTIONS_FILE`); it holds no secrets.
- UI: "AI agent access (MCP)" in a connection's actions menu (sidebar and connections page) opens a dialog with Off / Read only access, the label shown to agents,
  an optional keychain password and "Copy client configuration". The dialog shows the endpoint it opened with and keeps sending it, so after a 409 every Save fails until it is reopened. The client configuration is fetched when the dialog opens (shared connections only) so the copy runs inside the click. Shared connections carry an "MCP" badge, and the edit dialog warns that endpoint changes stop sharing.
