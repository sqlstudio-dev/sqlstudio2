# SQL Studio administration — shared workspace, MySQL first

## Objective

Turn the SQL Editor's Administration navigator into a working tool for the connected server. Start with a MySQL user opening **Administration → Server Status**, seeing live values and refreshing them without losing the current query or its results. Oracle and other connectors should be able to contribute their own pages to the same workspace.

## Architecture

- **React owns the workspace.** Reuse the Schemas / Administration switch, administration document tab, keyboard navigation, loading and error states. Share renderers for labeled values, tables and time-series charts. Use stable page IDs for navigation and cache keys so labels can change independently.
- **The connector owns database knowledge.** Add an optional administration provider to `backend/app/plugins/base.py`. Each provider declares its groups, page IDs, labels and view kinds, probes server capabilities when needed, and implements its catalog queries. Give MySQL its own provider. MariaDB should opt in explicitly to features verified on MariaDB, even though its connector inherits from MySQL.
- **The session owns access.** Suggested endpoints are `GET /api/sessions/{id}/administration` for the page catalog and `GET /api/sessions/{id}/administration/pages/{page_id}` for page data. Resolve the provider from the session's plugin. Validate page IDs against its catalog. Use the existing session lock and thread-pool execution, close cursors and bound result sizes. Return typed values with units, column definitions and sampling time where relevant.
- **Availability has two levels.** Show pages implemented for the connected server/version. If the account lacks access to a page or metric, explain the restriction. A failed query should offer retry. An engine without a provider gets one explanatory state. Replace the hardcoded engine lists and blanket “Unavailable” labels in `web/src/components/sql-editor/SqlEditorWorkspace.tsx`.
 
## MySQL delivery sequence

The MySQL connector provides Server Status, Client Connections, Status and System Variables, Data Export, Dashboard and Performance Schema Setup. Client Connections shows up to 200 visible sessions. Server Status and Dashboard take a second reading after 500 ms, then sample every two seconds while visible. Each keeps up to 60 readings for the open session. Performance Schema Setup refreshes every five seconds and reuses its last snapshot on reopen.

Data Export downloads a self-contained SQL file, a ZIP of per-object dumps, or a single table as CSV or JSON. The wizard supports column selection, encoding and CSV delimiters. SQL and ZIP require the MySQL `mysqldump` executable on the API host's PATH. The table context menu opens the CSV/JSON wizard with its source selected. Performance Schema Setup shows the server's current instruments and consumers and asks for confirmation before changing them.

### Remaining MySQL panels

- **Users and Privileges** lists grants and role assignments for the authenticated account.
- **Performance Reports** ranks statement latency, I/O waits and table I/O using Performance Schema counters.
- **Server Logs** reads the error log and general or slow query log tables where supported and permitted. **Options File** displays effective settings that MySQL attributes to a configuration file on the database host.
- **Data Import/Restore** previews the selected SQL dump or identifies a ZIP project, shows the default target schema, and requires typing its name before execution. SQL can switch schemas. The API host requires the MySQL `mysql` client on PATH. The upload limit is 256 MiB and the expanded project limit is 1 GiB. Restore runs in archive order on a separate client connection per file. Cancellation stops further client work. Earlier statements may already have committed.

| Milestone | Pages from the navigator | Deliverable |
|---|---|---|
| 1 — First usable release | Server Status | Show server version, hostname, uptime and connected threads from the active session. Use explicit MySQL variables and status counters. Include units, sample time and manual refresh. Handle a missing metric independently. |
| 2 — Inspect the server | Client Connections; Users and Privileges; Status and System Variables | Add bounded, filterable views. Distinguish sessions visible to the current account from a server-wide list. Start privilege inspection with the current account's grants. Separate status counters from configuration and global values from session values. |
| 3 — Performance | Dashboard; Performance Reports; Performance Schema Setup | Build the dashboard from real samples. Calculate rates from successive samples and reset the baseline after server restart. Gate reports on the available instrumentation. Start Setup with inspection of enabled instruments and consumers. |
| 4 — Data workflows | Data Export; Data Import/Restore | Design logical dump/restore jobs with explicit source, target and file location. Reuse existing job progress and cancellation patterns. Surface required tools and version compatibility. Preview the target and effects before a restore. |
| 5 — Instance operations | Server Logs; Options File | Define the execution host and privileges for each operation. Discover which logs the SQL connection can read; filesystem logs and configuration files need an explicitly configured host integration. Expose each operation only when its prerequisites are available. |

Deliver milestone 1 end to end before adding further menu entries. Track write actions such as terminating sessions, editing grants or changing instrumentation as separate increments with privilege checks, target confirmation and actionable errors.

## Acceptance criteria for milestone 1

1. A connected MySQL profile shows **Server Status**. Opening it retrieves server values through the MySQL provider. Refresh reads a new sample. Sampling pauses when the page is hidden or closed.
2. With two editor sessions open, each administration tab shows its own server. Closing a tab, disconnecting or switching sessions cannot display a late response from another session. Switching back to a query preserves its text and results.
3. Backend tests cover unsupported pages, insufficient privileges, unavailable metrics, closed sessions and cursor cleanup. A frontend test opens and refreshes the page and returns to a query using the keyboard. Update the placeholder assertions in `web/tests/workspaces.test.tsx`.
4. An opt-in MySQL integration test compares the displayed version with `SELECT VERSION()` on the same connection. A test provider with a different page catalog proves that adding a future Oracle provider requires no engine-name branch in the navigator.

## Oracle follow-up

Implement an Oracle provider using the same session API. Start with instance status from the Oracle views available to the login, then add session and performance pages according to Oracle capabilities and privileges. Reuse the status and table renderers; keep Oracle-specific queries, terminology and metrics in the Oracle provider.
