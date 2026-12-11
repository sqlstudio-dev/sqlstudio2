# SQL Studio — Independent Database Modeling Workspace

## 1. Objective and mandatory implementation strategy

Implement a complete offline visual database modeler as an independent SQL Studio feature. Use **React Flow (`@xyflow/react`)** as the interactive viewport, original TypeScript/React components, and optionally `elkjs` solely for automatic layout and routing. No second diagram rendering engine is required. ChartDB is a visual and interaction reference only; MySQL Workbench is a functional reference.

Target location (adapt to actual extension conventions): `D:\develop\sql.studio\sql.studio.features\ext\database.modeling\doc\database_modeling_tasks.md`.

Before coding, inspect extension registration, application shell, Connections home, workspace tab management, shared theme, native file dialogs, persistence, database plugin contracts, Schema Explorer, existing Visual Table Designer and SQL/Monaco integration. Inspect actual repository state; do not assume earlier tasks are complete. Reuse shared services and avoid unrelated refactors.

## 2. Visual references

### Primary visual reference: ChartDB

- [Live editor](https://app.chartdb.io/)
- [Product website](https://chartdb.io/)
- [Diagram examples](https://chartdb.io/templates)
- [Project overview and screenshots](https://github.com/chartdb/chartdb)
- [Public screenshot linked by the project README](https://github.com/chartdb/chartdb/blob/main/public/chartdb.png)
- [License](https://github.com/chartdb/chartdb/blob/main/LICENSE)

Review the public-facing UI and screenshots for compact table cards, aligned name/type rows, key indicators, relationship highlighting, canvas navigation, table colors, sidebar organization and interaction patterns. Adapt the visual ideas to SQL Studio's existing design language. Do not copy source, CSS, SVG assets, branding or mechanically reproduce implementation. Do not vendor ChartDB, add it as a dependency or Git submodule. Create original components with documented React Flow APIs. Preserve third-party notices for actual dependencies. The screenshot link is an external reference, not a bundled asset.

### Modeling home and independent navigation (user-supplied reference)

![Model navigation and model document card](references/model-home.png)

Use the separate modeling icon and document-card concept. Do not embed this workspace inside a connection tab.

### EER workspace (user-supplied functional reference)

![Workbench EER diagram with navigator, tools, grouped tables and relationships](references/eer-workspace.png)

Use this image to understand layers, colored table headers, relationship notation, navigator and diagram tools. Do not reproduce the old Workbench appearance literally. ChartDB-style compact modern cards and SQL Studio theme take precedence.

### React Flow documentation

- [Overview](https://reactflow.dev/)
- [Custom nodes](https://reactflow.dev/learn/customization/custom-nodes)
- [Custom edges](https://reactflow.dev/learn/customization/custom-edges)
- [Handles](https://reactflow.dev/learn/customization/handles)
- [Database schema node example](https://reactflow.dev/ui/components/database-schema-node)
- [Layouting](https://reactflow.dev/learn/layouting/layouting)
- [ELK.js](https://github.com/kieler/elkjs)

Use examples as API guidance; verify licenses before incorporating any example code. Install dependencies through the repository's existing package manager, pin versions via its lockfile and document compatibility.

## 3. Application navigation and home

- Add a dedicated Database Modeling activity-bar entry at the same level as Connections, with an original connected-tables SVG icon and tooltip.
- Register through the existing extension/navigation infrastructure. No active connection is required. Switching workspaces preserves each workspace's tabs and state.
- Create a Modeling home panel comparable to Connections: New Model, Open Model, Recent Models, Import and Reverse Engineer. Model cards show name, engine/version, path, modification date, schema/table/diagram counts and optional thumbnail.
- Card actions: Open, Rename, Duplicate, Export, Reveal in file manager, Remove from Recents, Delete. Removing from recents never deletes a file; deletion requires confirmation.
- New Model dialog: name, description, author, target engine/version, default schema and supported defaults, file location. Engine choices come from installed plugins. No connection or credentials required.

## 4. Workspace layout and interactions

```text
Activity bar | Model document tabs / diagram tabs
             | Main modeling toolbar
             | Navigator | Tool strip | React Flow canvas | Properties
             | Validation / output / status
```

Use resizable, collapsible panels and existing splitters. Persist widths and active tabs. Support multiple models and diagrams, full canvas mode, keyboard shortcuts and platform-native file dialogs where available. Do not show connection-specific controls in offline mode.

Canvas: pan, zoom, fit all/selection, minimap, background grid, configurable snap, rectangle and multi-selection, drag/drop, resize, context menus, selection/hover feedback and restoration of viewport. Use original themed UI; avoid default demo appearance. Support mouse and trackpad. Disable canvas shortcuts while text fields or Monaco have focus.

Toolbar: Select, Pan, Add Table, Place Existing Table, Add View, Note, Layer, 1:1, 1:N, N:M, identifying/non-identifying relationship, relationship using existing columns, delete, auto arrange, undo/redo, save, validate. Tools have tooltips, selected states and Escape cancellation. Clicking canvas with Add Table active creates a draft at flow coordinates and opens the designer; cancellation must not leave unintended objects.

## 5. Domain model and state architecture

Keep database model independent of React Flow nodes/edges. Prefer existing shared schema types; extend rather than duplicate. Define stable IDs (not object names) for model, schemas, tables, columns, keys, constraints, indexes, views, routines, triggers, diagrams and placements. A diagram placement references the model object and stores position, dimensions, color, expansion, lock and visibility. Relationship routes reference FK IDs and diagram placements. Multiple diagrams can reference the same table. Renaming a table or column must preserve relationships. Removing a placement is distinct from deleting a model object; deletion must show dependencies and require confirmation where appropriate.

Separate domain commands from presentation, and derive flow nodes/edges from model and diagram state. Keep transient selection/drag state out of durable definitions. Maintain one authoritative FK definition per relationship, including ordered composite column pairs. Avoid serializing React component state or credentials.

Suggested extension structure: `src/components`, `src/diagram`, `src/models`, `src/services`, `src/store`, `src/icons`, `tests`, `doc`. Adapt to actual repository conventions.

## 6. Table cards and other nodes

Implement original custom React Flow nodes. Table cards show colored header, table icon, name and optional schema; compact column rows with aligned names and types, PK/FK/unique/nullable/generated indicators and stable column-level handles. Optional collapsible indexes, FKs and triggers sections. Support collapsed/expanded mode, auto/manual sizing, locked position, configurable color and type visibility. Highlight connected columns/tables when an edge is selected or hovered. Use existing object SVG icons and shared theme tokens; create original missing assets. Update React Flow node internals when handles move or rows collapse; provide a stable fallback anchor for hidden columns. Double-click opens existing Visual Table Designer in offline mode.

Implement views, notes and visual groups. Notes support multiline text, color, font size, resize and lock. Layers support title, color, opacity, border, resize, move, visibility, lock, stacking and moving contained objects together. Layers and notes generate no DDL. Keep group coordinate transforms consistent when reparenting nodes.

## 7. Relationship designer and rendering

Use original custom React Flow SVG edges, orthogonal paths, Crow's Foot cardinality and optionality markers, solid/dashed identifying style, labels, hover/selection, editable waypoints, automatic and manual routing. Handle self-references, parallel edges, composite keys, cross-schema references where supported and collapsed nodes. Keep edges attached while nodes move or resize. Do not interpret one edge per column as separate FK constraints.

Create relationships by selecting a toolbar mode and clicking tables, or dragging between compatible handles. Open relationship editor to choose ordered local/referenced columns, name, supported referential actions and nullability/uniqueness. Explicitly offer missing FK columns; do not silently modify existing definitions. N:M wizard creates a junction table with keys and two FKs as one undoable command. Validate target candidate key, column compatibility, cardinality and engine restrictions using plugin rules. Derive displayed cardinality from actual key/uniqueness/nullability semantics; distinguish conceptual constraints not enforceable by the target engine. No live SQL execution on diagram edits.

## 8. Automatic layout

Use React Flow as the only viewport. Implement Auto Arrange using ELK.js if needed; it is a calculation helper, not a renderer. Use measured node dimensions and port positions. Support LR/TB layout, configurable spacing, selected or whole diagram, groups and locked positions. Preserve manual routes unless explicitly reset; prevent overlap with locked nodes where feasible. Layout is explicit, undoable and must not run after every edit. Consider worker execution and stale-result cancellation for large diagrams. Keep manual editing available if layout fails.

## 9. Model navigator and inspector

Navigator tree: diagrams, schemas, tables, views, routines, layers, user types and documentation as supported. Reuse shared tree components against local metadata. Search/filter, create, rename, delete, expand, drag existing objects onto canvas, locate on diagram, show placement status and open editors. Multiple diagrams share object definitions but have independent placements, routes, visibility and viewport.

Inspector shows selected object properties: table name/schema/comment, placement X/Y/size/color/lock/expanded, relationship endpoints/mappings/cardinality/actions/line style/routing, layer and note appearance. Support editable fields with validation and multi-selection where sensible. Keep navigator, inspector and viewport synchronized.

## 10. Database plugins and shared Table Designer

Reuse existing plugin API as authority for engine/version capabilities, data type descriptors and parameters, column attributes, indexes, constraints, FK actions, trigger/partitioning capabilities, identifier quoting, validation, metadata and DDL generation. Add offline capability resolution using model target engine/version. No shared UI switches on MySQL vs SQL Server; plugin-specific behavior lives in plugins. Model creation does not require querying a server. Distinguish offline defaults from live server metadata; report unavailable capabilities rather than inventing them.

Refactor existing Visual Table Designer to support connected and offline modeling modes through adapters. Share columns (including trailing blank row and plugin-driven searchable type selector), indexes, FKs, triggers, partitioning and options as implemented and supported. Offline Apply changes local model only; Revert restores draft; connected mode preserves existing SQL preview/execution behavior. If earlier designer tasks are incomplete, implement required reusable functionality or report concrete blockers; do not expose fake tabs. Validate changes against target plugin. Updating table definitions refreshes every placement. Target engine changes must report incompatible types/features and require explicit migration decisions.

## 11. Persistence, history and shortcuts

Use versioned JSON model files (proposed `.sqlmodel`, adapt to existing format). Include metadata, engine/version, schema objects, stable IDs, diagrams, placements, routes, layers, notes and settings. Implement New/Open/Save/Save As, atomic safe writes, schema validation, migrations, corrupt-file handling, recents and autosave recovery. Persist panel sizes and viewport using existing workspace settings as appropriate. Do not persist passwords or connection secrets. Closing dirty tabs prompts Save/Discard/Cancel. Restoring a document never executes SQL.

Undo/redo via commands or existing history infrastructure: create/delete/rename/edit objects, FK changes, move/resize, layers/notes, color, routing and auto-layout. Coalesce each drag or resize into one command. Clear redo on new edits. Track saved revision accurately. Support Ctrl/Cmd+S, Shift+S, Z, Shift+Z, Ctrl+Y where appropriate, A/C/V/D, Delete, Escape. Copy/paste must remap stable IDs correctly and preserve only valid references.

## 12. Reverse engineering, forward engineering and validation

Reverse engineering wizard optionally selects an existing connection, schemas and objects, retrieves metadata through plugins, previews import, creates local model and arranges diagram. Import tables, columns, PK/FK, indexes, constraints, views, routines, triggers and supported options. Read-only against source DB, with progress and cancellation; warn about inaccessible/unsupported metadata and never silently lose it.

Forward engineering generates deterministic SQL through plugins, orders dependencies, handles cycles using dialect-supported strategies, validates model first and shows SQL in existing Monaco preview. Copy/export SQL or open SQL tab. Optional execution against explicit target connection requires confirmation and capability checks; never auto-execute. Do not require AI or external services for DDL generation.

Validation panel: errors/warnings with affected object navigation; detect duplicate names, invalid types/parameters, broken references, incompatible columns, missing candidate keys, invalid identifiers/defaults and unsupported features. Distinguish definite errors from offline checks requiring a live server.

## 13. Export, theme and icons

Export entire diagram, selected objects or viewport to PNG/SVG, PDF if existing export infrastructure supports it. Include nodes, edges, markers, notes and layers; exclude editor controls. Support transparent/solid background, scale and grid options. Ensure offscreen elements are included for whole-diagram export. Test text and edge export fidelity.

Create original SVGs for modeling activity, model document, diagram, add table/view/note/layer, relationship modes, auto-layout, validation, reverse/forward engineering, pan, select, snap, fit and lock. Reuse existing icons first. Consistent stroke, theme colors/currentColor, transparent backgrounds. Use shared tokens compatible with existing dark theme and future light theme. Do not bundle the reference screenshots as runtime assets.

## 14. Performance and tests

Use stable callbacks, memoized nodes, selective state subscriptions, batched updates and simplified low-zoom rendering where useful. Benchmark representative connected graphs of 50/100/500/1000 tables; record machine, dataset, render/layout timings and interaction observations rather than promising unsupported frame rates.

Tests: domain IDs and rename/delete integrity; composite FK mappings; plugin offline capabilities; multi-diagram synchronization; persistence/migrations/recovery; undo/redo; edge endpoints and cardinality; self/parallel edges; hidden handles; layer coordinate changes; locked nodes and layout; offline table editing; workspace switching; export; dependency-ordered DDL and cyclic references. Add E2E workflow: create model offline, add two tables, configure FK, arrange, save, reopen, edit and export SQL. Test MySQL and SQL Server using disposable databases when available; do not run destructive tests against production. Report live vs mocked tests separately and exact commands/blockers.

## 15. Implementation milestones and acceptance

1. Independent navigation/home, model file and workspace lifecycle.
2. React Flow canvas, table nodes, navigator/inspector, shared offline designer.
3. Relationships, routing, layers, notes, undo/redo and layout.
4. Plugin offline validation, reverse/forward engineering, SQL preview.
5. Multiple diagrams, export, recovery, performance, tests and docs.

Continue through milestones; do not stop at a demo or plan. No placeholder actions. Acceptance requires a user to open Modeling without a connection, create a target-engine model, visually create/edit tables, create valid relationships, save/reopen, switch workspaces without losing state, generate SQL without executing it, and verify shared plugin behavior. Existing Connections/SQL Editor must continue working. No ChartDB source/assets/dependency or mandatory cloud calls. Report any incomplete features explicitly rather than claiming success.

## 16. Final implementation report

Report modified/new files, architecture and plugin contract changes, dependency versions/licenses, model file format, screenshots of actual UI (home, diagram, relationship editor, offline designer), test/build/lint/typecheck results, live test status, performance measurements, remaining limitations and exact reproduction commands. Include git diff summary; do not commit unless requested. Review licensing and verify ChartDB absence from dependency tree and source changes. Do not claim UI screenshots or live runs if not actually performed.
