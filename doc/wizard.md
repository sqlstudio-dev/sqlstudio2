# TASK: Implement the SqlStudio Database Migration Wizard

**Audience:** Codex and Claude Code. This is an implementation assignment, not a request for a proposal. Modify the repository, run tests, and report actual results.

## 1. References and preparation

Use the [MySQL Workbench Migration Wizard manual, section 10.8](https://dev.mysql.com/doc/workbench/en/wb-migration-wizard.html) as the primary workflow reference. Review all twelve linked subsections and their screenshots before coding. Also consult the [visual guide](https://dev.mysql.com/doc/workbench/en/wb-migration-overview-steps.html), the [migration chapter](https://dev.mysql.com/doc/workbench/en/wb-migration.html), and [SQL Server type mappings](https://dev.mysql.com/doc/workbench/en/wb-migration-database-mssql-typemapping.html).

![Provided Workbench wizard reference](images/workbench-migration.png)

The screenshot defines the 15-screen navigation structure. Adapt it to SqlStudio styling; do not copy Workbench source code or introduce it as a dependency. The requirements below extend Workbench to bidirectional migrations and persistent projects.

Read AGENTS.md, CLAUDE.md and applicable repository instructions. Inspect frontend, backend, database adapters, metadata, SQL generators, persistence, event transport, tests and existing UI. Reuse existing implementations. Proposed module names are illustrative; actual repository conventions take precedence.

## 2. Scope

Required directions: MySQL to MySQL, SQL Server to SQL Server, SQL Server to MySQL, MySQL to SQL Server. Support schema-only, data-only, schema plus data, and SQL export without execution. Allow selected schemas, objects and tables. Additional engines and generic ODBC are future extensions; use existing native adapters. Continuous synchronization and schema diff are separate features.

## 3. UI and reusable wizard framework

Add an independent Migration activity-bar icon and sidebar, separate from Connections and Modeling. Provide new/open/rename/duplicate/delete projects, recent projects and execution history. Open projects in independent workspace tabs; support multiple open projects with isolated state.

Use **XState v5 and @xstate/react** for frontend workflow orchestration. Check package compatibility and existing dependencies before installing. Use existing form and validation libraries; React Hook Form and Zod are optional if needed, not mandatory additions. Do not introduce a new UI framework or a second global state store unnecessarily.

Build reusable, domain-neutral components: WizardLayout, WizardSidebar, WizardStep, WizardFooter, WizardProgress, WizardStepStatus. Use existing theme tokens, icons, controls, dialogs, tables and SQL editor. Support light/dark themes, keyboard navigation, accessible labels, resizable sidebar, scrollable content and persistent footer. Group steps exactly as in the supplied screenshot. Display active, pending, running, completed, warning, failed, skipped and invalidated states. Footer: Back, Next, Cancel, Save and Finish as appropriate.

```text
Migration workspace tab
+----------------------+---------------------------------------+
| Grouped step list    | Current step title and description    |
| Overview             |                                       |
| Source & Target      | Step-specific forms / tables / SQL    |
| Object Migration     | Progress, warnings and errors         |
| Data Migration       |                                       |
| Report               |                                       |
+----------------------+---------------------------------------+
| Cancel / Save                          Back / Next / Finish  |
+--------------------------------------------------------------+
```

### XState requirements

Use typed events, context, guards, actions and invoked actors. Define explicit configuration, loading, review, failure and retry states. Separate long-running schema creation and transfer lifecycle from simple navigation. Derive navigation permissions from state; do not duplicate them in component-local flags. Keep the generic wizard UI independent of migration-specific state machines.

Use invoked actors for metadata requests; propagate AbortSignal where supported. Backend jobs must have unique execution IDs and explicit start/cancel/status APIs or equivalent IPC. Stopping a frontend actor is not proof of backend cancellation. Subscribe to progress and reconcile against authoritative backend status on reconnect. Unsubscribe on unmount; closing a tab must not silently cancel a job. Do not automatically start destructive jobs when entering or restoring a state. Guard duplicate submissions and use backend idempotency controls.

Persist versioned project data and safe navigation state, not credentials or live actor references. Restoring an XState snapshot must never replay a database write. Reconcile interrupted jobs before allowing resume. Test transitions, guards, invalidation, stale responses, duplicate events and restore behavior.

References: https://stately.ai/docs/xstate and https://stately.ai/docs/xstate-react

## 4. Required wizard screens

| Group | Step | Functional requirements |
|---|---|---|
| Overview | 01 Overview | Explain modes, permissions, compatibility, backups and prerequisites. No writes. |
| Source & Target | 02 Source Selection | Existing/new connection, test, version, capabilities; source is read-only. |
| Source & Target | 03 Target Selection | Test connection, permissions, version, capabilities and source/target identity conflicts. No writes. |
| Source & Target | 04 Fetch Schemas List | Real metadata retrieval, progress, logs, retry and cancellation. |
| Source & Target | 05 Schemas Selection | Search, multi-select, destination names and explicit namespace mapping; detect collisions. |
| Source & Target | 06 Reverse Engineer Source | Retrieve complete supported metadata, progress and per-object failures. |
| Object Migration | 07 Source Objects | Hierarchical selection, filtering, counts, dependencies and unsupported indicators. |
| Object Migration | 08 Migration | Convert definitions, map types, resolve dependencies, generate target SQL and classify warnings/errors. No writes. |
| Object Migration | 09 Manual Editing | Editable names, types, defaults, constraints and target SQL; source/target SQL tabs, validation and reset. |
| Object Migration | 10 Target Creation Options | Choose creation/export mode, existing-object policy, error policy and verification; review complete plan. |
| Object Migration | 11 Create Schemas | Explicitly approved execution, ordered statements, real progress, cancellation and partial results. |
| Object Migration | 12 Create Target Results | Per-object SQL, duration, status, errors, validation and safe retry. |
| Data Migration | 13 Data Transfer Setup | Table selection, batches, concurrency, identity, existing rows, consistency, verification and recovery options. |
| Data Migration | 14 Bulk Data Transfer | Backend streaming, real progress, committed rows, speed, elapsed time, ETA when estimable, cancellation and errors. |
| Report | 15 Migration Report | Actual results, warnings, skipped/unsupported objects, validation, timings and export. |

Use the official manual subsections 10.8.1 through 10.8.12 for detailed screen references. Preserve the above grouping even when modes skip irrelevant steps; show why a step was skipped. SQL-only mode must never execute DDL or transfer data. Data-only mode must validate existing target table compatibility.

## 5. Metadata, mapping and planning

Reuse a normalized schema representation shared with Modeling where practical; never depend on React Flow or diagram coordinates. Retrieve tables, columns, PK/FK, composite keys, unique/check constraints, indexes, views, routines, triggers, defaults, identity, computed/generated columns, collations, character sets and sequences where applicable. Distinguish SQL Server database/schema namespaces from MySQL databases; never silently flatten conflicting names.

Centralize dialect-specific type conversion in an extensible registry. Mapping results include target definition, warnings, potentially lossy flag and manual-review requirement. Validate against target version, ranges, precision, length, encoding, collation, defaults and identity semantics. Examples are candidates, not unconditional rules:

| SQL Server | MySQL candidate |
|---|---|
| NVARCHAR(n) / NVARCHAR(MAX) | VARCHAR(n) / LONGTEXT |
| BIT | TINYINT(1) |
| DATETIME2 | DATETIME(6), possible precision loss |
| UNIQUEIDENTIFIER | CHAR(36) |
| VARBINARY(MAX) | LONGBLOB |
| MONEY | DECIMAL(19,4) |
| IDENTITY | AUTO_INCREMENT |

| MySQL | SQL Server candidate |
|---|---|
| INT UNSIGNED | BIGINT |
| BIGINT UNSIGNED | DECIMAL(20,0) |
| LONGTEXT / LONGBLOB | NVARCHAR(MAX) / VARBINARY(MAX), validate limits |
| DATETIME | DATETIME2 |
| AUTO_INCREMENT | IDENTITY |
| ENUM | NVARCHAR plus suitable constraint |
| JSON | Version-dependent representation |

Conversion statuses: pending, converted, warning, unsupported, failed, manually-resolved. Never silently discard unsupported properties or pretend cross-engine routines/triggers are semantically equivalent. Require explicit resolution or exclusion of blocking objects. Preserve manual SQL overrides on regeneration; invalidate affected approvals. Manual SQL must be reviewed as executable content, not assumed safe because it was edited in the UI.

Build deterministic dependency-aware plans. Handle circular and self-referencing FKs, composite keys, dependent views, routines and triggers. Create base tables and required keys first; defer other constraints or indexes where appropriate. Finalize deferred objects after transfer and validate before success. Do not globally disable constraints by default. Track deferred work explicitly in creation results and final report.

## 6. Backend architecture

Keep database work in the existing backend runtime. Frontend XState controls navigation; backend is authoritative for execution, committed operations, cancellation and recovery.

```text
Wizard UI -> XState -> existing API/IPC -> Migration Orchestrator
  -> source/target adapters -> schema introspection -> normalized model
  -> type mapping -> conversion -> dependency planner -> SQL generator
  -> schema executor -> streaming transfer -> validation -> report
  -> project repository / durable execution journal
```

Extend adapters only as needed: list schemas, introspect schema, stream typed row batches, write batches, execute statements, report capabilities. Capabilities include streaming, native bulk writes, transactional DDL, identity insert, constraint handling, cancellation and consistent snapshots. Avoid duplicate SQL generators and new runtimes. Escape identifiers using dialect-aware quoting; parameterize values or use native bulk APIs.

## 7. Persistence and lifecycle

Persist project ID, name, format version, connection references, current step, step statuses, schema/object/type mappings, creation and transfer options, generated statements, manual overrides, timestamps and execution references. Persist immutable execution records, committed batches, checkpoints and reports. Never persist credentials, tokens or unnecessary source rows.

Changing source invalidates metadata and downstream plans; changing target invalidates target mappings and SQL; changing selections or mappings invalidates affected plans; editing SQL invalidates approval. Ignore stale asynchronous results using request/plan revision IDs. Navigating backward never undoes applied changes. Prevent concurrent conflicting executions against the same target objects.

Execution statuses: draft, planning, ready, running, cancelling, cancelled, partially-applied, completed-with-warnings, completed, failed, interrupted. Use unique execution IDs, plan fingerprints and durable operation results. On restart or disconnect reconcile uncertain outcomes rather than assuming success or replaying writes.

## 8. Execution safety

Default to no drop, replace or truncate. Existing target objects must not be silently overwritten. Require explicit confirmation for execution and separate destructive confirmation identifying target and affected objects. Verify target identity, permissions and relevant schema drift immediately before writes. Source adapter operations must remain read-only. Prevent writes to original source objects even through aliased connections.

DDL is not universally transactional; MySQL implicit commits must be respected. Record committed effects, distinguish cancellation from rollback and report partial application. Retry only after reconciling actual target state. Never promise recovery of dropped data. Do not log credentials or row contents by default. Use safe statement handling for routines and multi-statement scripts; do not split SQL naively on semicolons.

## 9. Bulk transfer and verification

Stream source rows and write bounded batches with backpressure, configurable concurrency, transaction sizes and timeouts. Bound memory by bytes as well as row counts, including large objects. Never route table data through frontend state. Use typed representations preserving NULL, empty strings, Unicode, binary, decimal precision, large integers, date/time, UUID and JSON. Do not insert into prohibited generated columns. Preserve identity values when requested and validate subsequent generated values.

Existing-row policies: fail-if-not-empty (default), append, skip-existing, upsert, truncate-and-copy. Expose only supported policies and require stable keys for key-based policies. Truncation requires explicit confirmation. Validate target compatibility before transfer.

Use consistent source snapshots where supported; otherwise warn about concurrent modifications. Report estimated counts as estimates; unknown totals use indeterminate progress. Emit throttled progress events with attempted and committed counts, per-table status, throughput and errors. Cancel cooperatively and report committed effects.

Persist stable source checkpoints and committed batch boundaries. Do not resume using unordered offsets. Handle ambiguous commit outcomes by reconciliation; if safe retry cannot be guaranteed, block it and offer an explicit restart strategy. Tables without stable keys may require full restart. Validate source and target state before resuming.

Verify target schema, row counts (accounting for existing-row policies), constraints and optional canonical checksums where meaningful across dialects. Distinguish passed, failed, skipped and unavailable checks. Do not report complete success with unresolved errors or deferred constraints.

## 10. Reporting

Show source/target, configuration, selected schemas, created/skipped/unsupported objects, statement results, transferred/failed rows, validation, warnings, errors, timestamps and duration. Export JSON, Markdown, HTML and generated SQL separately. Store history without secrets. Escape report content appropriately.

## 11. Implementation sequence

1. Inspect repository and official references; identify integration points and test conventions.
2. Implement reusable wizard UI, XState workflow and persistence.
3. Implement source/target discovery, introspection and selection.
4. Implement conversion, mapping, dependency planning and manual SQL review.
5. Implement approved target creation and result reconciliation.
6. Implement streaming transfer, progress, cancellation, recovery and verification.
7. Implement reporting, security/performance hardening and tests.

Keep the application working after each phase. Do not stop at scaffolding or mock screens.

## 12. Tests and acceptance criteria

- AC01: Independent Migration activity-bar item, sidebar and workspace tabs; projects persist and reopen.
- AC02: All 15 steps work with guarded navigation, mode-specific skipping, light/dark themes and existing UI components.
- AC03: XState transitions, invalidation, stale responses, cancellation, duplicate starts and safe restoration are tested.
- AC04: Actual source/target connectivity, schema discovery, introspection and object selection.
- AC05: All four migration directions implemented and individually verified; unsupported objects are visible.
- AC06: Editable mappings and SQL, deterministic dialect generation, preserved overrides and dependency planning.
- AC07: Explicit execution approval, target identity/drift checks, destructive safeguards and actual statement results.
- AC08: Streaming transfer with bounded memory, typed values, real progress, safe cancellation and recovery.
- AC09: Validation, persistent execution history and report/SQL export.
- AC10: No mocked production behavior, unnecessary dependencies or regressions.

Unit tests: mapping ranges, normalization, hostile identifiers (quotes, brackets, backticks, reserved words, Unicode), SQL generation, circular/composite dependencies, project serialization, override preservation, state transitions, checkpoints and reports.

Backend integration tests: introspection, DDL, streaming/batching, large tables and LOBs, Unicode, binary, decimals, identity, existing-row policies, source consistency, connection loss, ambiguous commits, cancellation, partial failure and retries.

Frontend tests: navigation, all screens, selection, editing, validation, progress, destructive confirmation, reconnect and report rendering.

Live tests must be opt-in for each of the four directions, using isolated test databases or explicitly created test objects. Reuse repository environment conventions. Never hardcode credentials or destructively test user databases. Report unavailable infrastructure and unverified directions explicitly.

## 13. Required final agent report

Run relevant formatting, lint, type checking, build and test commands. Fix introduced regressions; never disable tests to obtain a pass. Report implementation summary, architectural decisions, modified files, dependencies and justification, wizard steps, supported directions, reused components, test commands/results, live test results, manual verification instructions, limitations and acceptance criteria status. Distinguish implemented/tested, implemented/unverified, partial, missing and blocked. Do not claim completion based on mock results.

**Definition of done:** A user can complete the entire wizard with real database operations, review and approve SQL, migrate actual data, verify results and export a report. Backend execution remains authoritative and safe across failures and restarts.

**Specification notes:** The official section 10.8 index and supplied screenshot establish the reference workflow. Individual manual pages and repository integration points still require inspection by the implementing agent. XState, bidirectional support, persistent projects and recovery are SqlStudio design extensions, not claims about Workbench behavior.
