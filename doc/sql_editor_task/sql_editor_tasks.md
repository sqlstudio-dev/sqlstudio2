# Codex task — MySQL schema explorer and advanced SQL editor

## Repository and delivery

- Work in the existing SQL Studio repository. The intended task document path is `d:\develop\sql.studio\sql.studio.features\ext\endless.editor\doc\sql_editor_tasks.md`.
- Inspect the repository and reuse its existing frontend framework, SQL connection/session layer, backend APIs, component library, design tokens, tab model, persisted settings, and test framework. Do **not** create a disconnected demo.
- Reference UI: the supplied screenshot of SQL Studio showing the left **Navigator / SCHEMAS** placeholder and the basic SQL editor. Reference explorer structure: the two supplied screenshots of MySQL Workbench's schema tree.
- Deliver complete, integrated, tested functionality. Avoid mocked database content and placeholder click handlers.

## Feature A — Functional SCHEMAS explorer

Replace **“Schema browser unavailable”** with a working asynchronous, interactive tree for the current MySQL connection. Use a structure matching the reference screenshots:

```text
SCHEMAS
├── sqlstudio                                 [schema]
│   ├── Tables                               [collection]
│   │   └── <table>                          [table]
│   │       ├── Columns                      [collection]
│   │       │   └── <column>                 [column]
│   │       ├── Indexes                      [collection]
│   │       │   └── <index>                  [index]
│   │       ├── Foreign Keys                 [collection]
│   │       └── Triggers                     [collection]
│   ├── Views                                [collection]
│   │   └── <view>                           [view]
│   ├── Stored Procedures                    [collection]
│   │   └── <procedure>                      [procedure]
│   └── Functions                            [collection]
│       └── <function>                       [function]
└── sys                                      [schema]
    └── ...
```

### Backend/metadata

1. Enumerate schemas visible to the active session, respecting privileges; avoid assuming system schemas are hidden. Query `INFORMATION_SCHEMA.SCHEMATA` or the supported driver metadata API; filter by user-supplied search text only. Never hard-code `sqlstudio`, `sys`, or specific object names.
2. Load collection contents **lazily on expansion**, with loading indicators and useful empty, unauthorized, disconnected, and query-error states. Fetch table/view names, routines distinguished by `ROUTINE_TYPE`, columns, keys, indexes, triggers, and foreign keys from appropriate metadata. Ensure supported MySQL versions and variants are handled sensibly.
3. All operations must use the existing active connection/session API and its lifecycle. Prevent stale asynchronous responses from rendering after connection change, disconnect, or node collapse. Cache metadata per connection/schema/node; refresh invalidates the appropriate cache. Avoid excessive metadata round trips; use pagination or windowing/virtualization for large trees if supported.
4. Quote identifiers correctly with backticks (doubling embedded backticks), never interpolate untrusted schema/object names into SQL without validated identifier quoting. Parameterize metadata filter values where possible. Do not fetch table data solely to populate the tree.

### Tree interactions

5. Expand/collapse with chevrons, keyboard Arrow keys, Enter, Home/End, and accessible tree semantics; retain selection and expanded state across appropriate local UI rerenders. Persist expansion state per connection when the existing settings layer supports it.
6. Single click selects, double click table/view opens a data preview (`SELECT * ... LIMIT <configurable default>`), double click routine opens definition/read-only inspector (or existing object editor when available). Double click schema should expand or collapse (do not execute arbitrary SQL).
7. Right-click context menu, scoped by node type. Implement actions only where existing permissions/backend support them, with sensible disabled/error behavior:
   - Schema: **Set as Default Schema**, **Refresh**, **Copy Name**, **Copy Qualified Name**, **Create Table/View/Procedure/Function** (where supported).
   - Tables/Views: **Select Rows (LIMIT 1000 default)**, **Select All Rows** (with warning for large tables), **View/Edit Data**, **Show DDL**, **Copy SELECT Statement**, **Copy Name**, **Refresh**, optionally existing Alter/Drop actions with confirmation.
   - Columns: **Copy Name**, **Copy Qualified Name**, **Insert Column Name into Editor**, **Show Column Details**.
   - Routines: **Show Definition**, **Copy Name**, **Insert CALL/SELECT Template**, optionally execute through the existing query pathway.
   - Collections: **Refresh** and object creation where supported.
8. Selecting **Select Rows** or **Show DDL** opens a new or existing SQL query tab, inserts valid SQL with qualified/quoted identifiers and runs it through the **existing** execution pipeline (or uses existing query/tab UX). Show result grid, errors, duration, and cancellation consistently with manually executed SQL.
9. Add tree filter/search (schema and object names), refresh control, active/default schema indicator and connection-change handling. Make the sidebar resizable and preserve its existing lower **Schemas / Administration** layout.

## Feature B — Replace plain text SQL field with a modern editor

Use **Monaco Editor** (`monaco-editor`, with the framework-appropriate integration) if compatible with the project's WebView/build/CSP and packaging constraints. If not, prefer **CodeMirror 6** with an explicit rationale recorded in the PR and equivalent functionality. Do not integrate a heavyweight editor without checking bundle size, worker deployment and local/offline packaging.

Required:

1. MySQL SQL syntax highlighting (keywords, literals, strings, comments, operators, quoted identifiers), line numbers, current-line highlight, bracket matching, auto-indentation, multi-cursor editing, selection, find/replace, undo/redo, and dark theme matching the screenshot's existing dark styling.
2. SQL-aware completion for common keywords and built-ins and, as a second source, asynchronously fetched schema/table/column names from the active connection. Suggestions must use current schema and metadata cache; filter and quote names safely. Avoid making a backend request on every keystroke.
3. SQL formatting shortcut/action (use an established formatter if compatible, and ensure MySQL dialect). Toggle word wrap, minimap (off by default), font size, and optional whitespace display, storing preferences through the existing settings mechanism.
4. Keep current toolbar, Run button, `Ctrl+Enter`/`Cmd+Enter`, tab system, result panel, splitters, status bar, connection header, and persisted per-tab SQL text. Running selected text executes only the selection; otherwise execute the current statement under cursor, with an explicit **Run All** action for the whole editor. Parse delimiters carefully: semicolons inside strings/comments and MySQL `DELIMITER`-style routine scripts must not be naively split. If full script parsing is unavailable, handle it explicitly without silently executing incorrect fragments.
5. Show gutter diagnostics for detectable syntax problems when a suitable parser is available; **do not** promise server-accurate linting without server parsing support. Provide accessible editor labels and keyboard focus behavior, avoiding shortcuts that conflict with browser/OS conventions.
6. Support concurrent tabs without mixing content or connection context. Cleanly dispose editor models, listeners, workers and completion providers when tabs close or connections change. No external CDN or network dependency during normal local app operation.
7. When SQL editor is focused, schema context-menu **Insert into Editor** inserts at caret; when not focused, insert into the currently active SQL tab. Opening a query for a table preserves existing content by opening a new tab unless UX already offers a designated reuse action.

## Feature C — Explorer icon assets

Create a cohesive icon set matching the supplied dark theme and Workbench-inspired hierarchy, **without copying Workbench's proprietary icon files**. Place source SVGs under the project's existing asset/icon directory (or `ext/endless.editor/assets/schema-icons/` if no common path exists). The attached downloadable starter set contains these filenames:

- `schema.svg`, `folder.svg`, `table.svg`, `view.svg`, `procedure.svg`, `function.svg`
- `column.svg`, `primary-key.svg`, `index.svg`, `foreign-key.svg`, `trigger.svg`

Design requirements: visually distinct silhouettes at 16×16, sharp at 100%/125%/150% DPI, transparent backgrounds, consistent stroke widths, subdued gray-blue for containers, blue/cyan for views/functions, amber for keys, violet for routines. Use `currentColor` where appropriate or accessible theme-aware variants; active/hover states must have sufficient contrast. Prefer SVG directly in UI or generate optimized raster variants through the existing asset pipeline. Add icon mappings for every node type, and include a fallback icon for unknown types.

## Acceptance criteria / tests

- On a live MySQL connection, the left sidebar lists all accessible schemas; expanding `sys` reveals **Tables, Views, Stored Procedures, Functions**, and expanding these reveals real objects (matching the reference behavior, not necessarily the exact data).
- Expanding a table shows real columns, indexes, foreign keys and triggers; empty collections communicate no items. No unexpected queries run just by browsing.
- Double clicking a table opens an executable qualified `SELECT` with a safe row limit and displays the actual results; **Show DDL** opens real DDL. SQL execution uses existing session and error/result handling.
- Multiple simultaneous connections and tabs do not leak names, metadata, completions, query results, or credentials between sessions.
- Tree refresh, filtering, loading errors, permissions restrictions, reconnects and rapidly expanding/collapsing nodes behave correctly. Large schemas remain responsive.
- SQL editor highlights MySQL, offers keyboard shortcuts, context-aware autocomplete, selection/current-statement/whole-script execution, and stores content/settings using project conventions.
- Icon sizes/alignment match tree row heights in collapsed and expanded states on Windows, macOS and Linux, including high DPI. Keyboard interaction and screen-reader labels work.
- Build, lint, type-check and existing tests pass. Add unit tests for metadata mapping, identifier escaping, SQL statement boundaries, icon mapping and editor state; integration/e2e tests for explorer and query execution using test MySQL or existing fixture infrastructure.

## Implementation approach

1. Inspect architecture and identify existing tree, DB metadata, query tab, results grid, settings, icon and testing modules. Write a brief implementation plan tied to actual files before modifying code.
2. Implement typed metadata service/repository, reusable schema-tree nodes and lazy loader, then interactions/context menu and query-tab integration.
3. Integrate Monaco (or documented fallback) with lifecycle-safe editor models, correct SQL run semantics, theme integration and metadata-driven completion.
4. Integrate icons; run tests; include screenshots of explorer expanded to tables/views/routines and SQL highlighted with results. Update the project's developer docs with any new dependencies and worker bundling instructions.

**Important:** Do not merely replace the placeholder with static rows. Finish backend-to-frontend integration, real query actions, icons and editor interactions. Preserve existing UX styling and cross-platform portability.
