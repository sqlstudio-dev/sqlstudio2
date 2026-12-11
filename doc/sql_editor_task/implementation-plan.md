# Schema explorer and SQL editor — implementation plan

Plan for `sql_editor_tasks.md`, tied to the files that exist today.

## What already exists

| Concern | Module |
| --- | --- |
| Sessions (one physical DB connection each, execution lock) | `backend/app/database/session.py`, `session_manager.py` |
| Engine-specific behavior | `backend/app/plugins/base.py` (`ConnectorPlugin`), `backend/plugins/mysql_connector.py` |
| Query execution, results, errors, cancel | `backend/app/services/sql_executor.py`, `backend/app/api/sql.py` (`/execute`, `/cancel`) |
| Workspace tabs, per-tab session/SQL/results | `web/src/workspaces/SqlWorkspaceSession.ts`, `web/src/reducers/sqlWorkspaceReducer.ts`, `web/src/context/WorkspacesContext.tsx` |
| SQL Editor tab with Navigator (Schemas / Administration placeholder) and splitter | `web/src/components/sql-editor/SqlEditorWorkspace.tsx`, `SqlEditor.tsx` |
| Result grid, errors, durations, time-series tabs | `web/src/components/results/*`, `web/src/components/timeseries/ResultTabs.tsx` |
| Persisted settings convention | `localStorage` with an `endless.` prefix and guarded access (`web/src/timeseries/config.ts`) |
| Tests | `backend/tests` (`unittest`, FastAPI `TestClient`), `web/tests` (Vitest + Testing Library, jsdom) |

There is no schema metadata API, no metadata cache and no code editor component yet.

## Editor choice: CodeMirror 6 (not Monaco)

Monaco was evaluated first, as the task asks, and rejected for this project:

- **Workers and `file://`.** The macOS and Linux hosts load `web/dist` from `file://` (WKWebView, WebKitGTK). Monaco relies on
  web workers; WebKit may refuse workers from file URLs, and Monaco's main-thread fallback is unsupported and slow.
  CodeMirror 6 needs no workers.
- **Bundle size.** Monaco's editor core alone is several MB before languages; the CodeMirror packages used here add a few
  hundred KB. The formatter is loaded on first use only.
- **Testability.** Monaco cannot run in the project's jsdom test environment; CodeMirror's state, transactions and commands
  can be tested there directly.
- **Offline packaging.** Both bundle locally with Vite; neither uses a CDN. CodeMirror has no extra worker assets to ship.

CodeMirror covers every requirement with official packages: `@codemirror/lang-sql` (MySQL dialect, highlighting,
keyword/built-in completion), `@codemirror/search` (find/replace), `@codemirror/autocomplete`, `@codemirror/lint`,
`@codemirror/commands` (undo/redo, indentation, multi-cursor), plus `@replit/codemirror-minimap` for the optional minimap and
`sql-formatter` (MySQL/MariaDB dialects) for formatting.

## Backend (Feature A, metadata)

1. `base.py`: `MetadataRequest`, `MetadataPage`, `ConnectorPlugin.metadata()` (unsupported by default) and a `schemaBrowser` flag
   in the plugin JSON.
2. `mysql_connector.py`: `INFORMATION_SCHEMA` queries with driver parameters (never interpolated names), a buffered cursor,
   pagination (`LIMIT`/`OFFSET` + 1 to detect more), MySQL 5.7/8 and MariaDB compatible columns.
3. `app/services/metadata_service.py`: runs a request on the **existing session** under its lock with a timeout (a running
   query makes it fail fast as "busy" instead of hanging), maps privilege errors to `unauthorized`.
4. `app/api/sql.py` + `app/models/responses.py`: `POST /api/sessions/{id}/metadata` with a validated request model.
5. Tests: SQL/parameters per kind, pagination, filter escaping, error mapping, API validation and unsupported engines.

## Frontend

1. **Metadata store** `web/src/schema/SchemaMetadataStore.ts`: per-session cache keyed by node, lazy loads, stale-response
   guards (session generation + per-key request tokens), invalidation on refresh/reconnect, disposal with the tab.
2. **Identifiers and statements** `web/src/sql/identifiers.ts`, `web/src/sql/statements.ts`: backtick quoting, qualified
   names, SELECT/SHOW/CALL templates; a MySQL-aware splitter (strings, quoted identifiers, `--`/`#`/`/* */` comments,
   `DELIMITER`), statement-at-cursor and lightweight diagnostics (unterminated literals/comments, unbalanced parentheses).
3. **Query documents**: `sqlWorkspaceReducer` gains documents (`Query 1`, `Query 2`, …) inside a SQL Editor tab, each with
   its own SQL and results, sharing the tab's session; persisted per connection through the settings convention.
4. **Editor** `web/src/components/sql-editor/CodeEditor.tsx`: CodeMirror with run selection / current statement / Run All,
   cancel, format, word wrap, minimap, font size, whitespace; schema completion from the metadata store.
5. **Explorer** `web/src/components/schema/`: accessible lazy tree (schemas → collections → objects → columns, indexes,
   foreign keys, triggers), filter, refresh, default schema indicator, context menus and double-click actions that open
   query documents and run through the existing execution path.
6. **Icons** `web/src/assets/schema-icons/`: the supplied starter set plus a fallback, mapped per node type.
7. Tests for each of the above; docs in `README.md`.
