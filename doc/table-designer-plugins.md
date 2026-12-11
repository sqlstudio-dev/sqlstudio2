# Table designer plugins

The table designer in the SQL Editor creates and alters tables for every database engine without knowing any dialect.
Everything engine-specific comes from the connection's connector plugin:

- which sections the designer shows;
- data types, column attributes and table options;
- index, foreign key, trigger and partitioning capabilities;
- reading an existing table;
- validation;
- the SQL that creates or migrates a table;
- the consequences of a change.

This page explains how a connector provides them. The contract lives in `backend/app/plugins/table_designer.py`, and
the dialect-neutral schema diff in `backend/app/plugins/table_diff.py`.

## How the pieces fit

```
SQL Editor tab (one session)
  └─ table design document ── draft (+ original when altering) ──► POST …/table-designer/plan
          │                                                            └─ designer.plan(context, draft, original, references)
          ├─ capabilities ◄── POST …/table-designer/capabilities  (designer.capabilities(designer.discover(connection)))
          ├─ Alter Table…  ── POST …/table-designer/definition   (designer.read_table)
          ├─ Show Create / Copy DDL ── POST …/table-designer/ddl  (designer.table_ddl)
          └─ Rename Table… ── POST …/table-designer/rename       (designer.rename_table)
Apply ──► the reviewed statements run one by one through POST /api/sessions/{id}/execute (the normal query path)
```

### Plugin declaration

- `ConnectorPlugin.table_designer()` returns a `TableDesigner`, or `None` when the engine has no designer.
  - With `None`, `/api/plugins` reports `tableDesigner: false`. The explorer then keeps its CREATE TABLE template and SHOW CREATE.
- `ConnectorPlugin.sql_dialect` names the explorer's SQL dialect: `mysql` or `tsql`. The front end defines the dialects in
  `web/src/sql/dialects.ts`. A dialect writes the explorer's own statements and splits scripts into what is sent to the server:
  - MySQL: statements separated by `;`, with `DELIMITER` lines honoured.
  - SQL Server: batches separated by `GO` lines, with repeat counts.

### Database access

- **Discovery.** `discover(connection)` runs once per session, on the session's own connection, under its lock.
  - A running query makes the request answer `busy` after 2 s.
  - The service caches the result on the session. `{"refresh": true}` discovers again, and every new session does.
- **Reading a table.** `read_table` and `table_ddl` also run under the lock.
  - A missing table should raise a `LookupError` (both shipped designers define `TableNotFoundError`). The API reports it as `missing`.
- **Foreign key references.** For plans with foreign keys, the service reads the referenced tables' columns through the
  plugin's metadata API and passes them to validation as `references`.
- **Plans.** `capabilities()`, `plan()` and everything they call must not touch the database.

### Applying

- The editor enables Apply only for a plan of exactly the current draft, without issues.
- Before anything runs it shows:
  - the target (connection, host, schema, server);
  - the plan's warnings, which must be acknowledged when any is `danger`;
  - the plan's `script` in an editable SQL editor.
- An unedited script runs the plan's `statements`. An edited script is split by the dialect, runs exactly as written, and is reported as manual SQL.
- DDL is not assumed to be transactional. The output reports every completed statement and the first failure with the server's own error.
- Afterwards the editor reads the table again, which becomes the new baseline, and refreshes the explorer.

## The contract

### Descriptors (declarative; the editor renders them)

| Declared | Purpose |
| --- | --- |
| `DataType(id, sql_name, category, parameters, attributes, aliases, deprecated, description, literal, display_name, min_version, availability)` | A type in the picker: grouped by `category`, searched by name and aliases. `literal` is private to the designer and says how literal defaults are validated and written. `min_version` and `availability` are shown to the user; a type the server cannot run is simply not declared. |
| `TypeParameter(id, label, kind, required, min, max, default, choices, max_items, max_length)` | A positional parameter: `integer`, `string`, `enum-list` or `choice`. For `integer`, `choices` lists keywords such as `MAX`. `default` is proposed, never applied silently. |
| `Attribute(id, label, kind, short, description, default, choices, min, max, pattern, requires, deprecated, filter_by, choice_groups)` | A column attribute or table option: `flag`, `integer`, `choice`, `text` or `column` (the id of one of the draft's columns). `short` gives a flag its own grid column. `text` values must match `pattern`, because they are written unquoted. `requires` names a flag that must be on. `filter_by` and `choice_groups` narrow choices by another field's value, for example the collations of the chosen character set. |
| `ComputedColumns(label, short, persisted_label, type_required)` | Generated or computed columns; `None` when unsupported. |
| `IndexSupport(types, default_type, comments, unique_constraints, max_columns)` with `IndexType(id, label, unique, descending, prefix_length, included_columns, filter)` | The Indexes section. `unique_constraints` says whether a UNIQUE constraint is a separate object from a unique index (SQL Server), or the same thing (MySQL). |
| `ForeignKeySupport(on_delete, on_update, default_action, cross_schema)` | The Foreign Keys section; the editor lists referenced schemas, tables and columns from the metadata API. |
| `TriggerSupport(timings, events, multiple_events, body_template)` | The Triggers section; the body is edited in the SQL editor. |
| `PartitioningSupport(strategies, alter, max_partitions)` with `PartitionStrategy(id, label, input, definitions, settings, values_hint)` | The Partitioning section. `input` is `expression`, `columns` or `column`; `definitions` is `range`, `list`, `count` or `boundaries`; `settings` are strategy attributes (partition function and scheme names, filegroup). `alter` says whether an existing table can be (re)partitioned in place. |
| `Capabilities(...)` | All of the above, plus the identifier and comment limits, `case_insensitive_names`, `warnings` (discoveries that failed), `alter` (existing tables can be altered) and `column_reorder` (existing columns can move). `sections` derives from what is declared: columns always; options when there are table options; the others when their support is set. |

### Drafts

`TableDraft` holds the schema, name, comment, options, ordered `ColumnDraft`s, `IndexDraft`s, `ForeignKeyDraft`s,
`TriggerDraft`s and an optional `PartitioningDraft`.

- **Ids.** Every object has a stable id. New objects get UUIDs in the editor; read objects get deterministic ids (`col-1`, `idx-2` …).
- **References between objects use column ids.** Index parts, foreign key pairs, partitioning columns and `column` attributes
  all point at column ids, so renaming a column never breaks them.
- **`origin`.** Facts a designer read from the server and needs later, such as default-constraint and primary-key names.
  The editor carries them back unchanged and never compares them.
- **Defaults are explicit:**

| `kind` | Meaning |
| --- | --- |
| `none` | No default. |
| `null` | SQL NULL. |
| `literal` | A value the designer escapes for the column's type. |
| `expression` | SQL written as given; `expression_problem()` keeps it one expression. |

- **Unique flags.** The UQ flag in the grid is a one-column unique index. The editor writes it to `indexes`; `ColumnDraft.unique` remains only for older drafts.

### Methods

| Method | Required | Purpose |
| --- | --- | --- |
| `discover(connection)` | yes | Version, edition and optional catalogs (charsets, collations, filegroups, alias types, type probes). Catch driver errors per catalog and add a warning, so missing privileges degrade to typed values with validation. |
| `capabilities(context)` | yes | The descriptors for this server, gated on `context.version`, `context.product`, `context.edition` and what discovery found. |
| `quote_identifier(name)` | yes | Safe for any name that validation accepts. |
| `create_table(context, caps, draft)` | yes | CREATE statements (plus indexes, triggers and comments as separate statements where needed). |
| `read_table(connection, context, schema, table)` | for Alter | The table as a draft. Unsupported objects are left out and described in `draft.origin["notes"]`; the diff never drops what it was not given. |
| `alter_table(context, caps, changes)` | for Alter | Statements for a `TableChanges` diff. Each statement must be valid alone, because the sequence is not atomic. |
| `table_ddl(connection, context, schema, table)` | optional | DDL of an existing table; by default `create_table(read_table(...))`. MySQL returns `SHOW CREATE TABLE` and `SHOW CREATE TRIGGER`. |
| `rename_table(context, schema, table, new_name)` | optional | Rename statements. |
| `script(statements)` | optional | One script that the dialect's splitter turns back into the same statements. MySQL wraps statements that contain `;` (trigger bodies) in `DELIMITER $$`; SQL Server separates batches with `GO`. |
| `literal_problem`, `identifier_problem`, `reference_problem`, `validate_table` | optional | Dialect rules. `reference_problem` compares a foreign key column with the referenced column's type as the metadata API writes it. |
| `validate_changes(context, caps, changes)` | optional | Changes the engine cannot make in place. SQL Server reports reordered columns, IDENTITY changes, temporal, memory and filegroup changes, and repartitioning. |
| `change_warnings(context, caps, changes)` | optional | Dialect consequences, added to the generic ones: dropped columns (`danger`), type changes, new NOT NULL, primary key changes, unique indexes and foreign keys on existing data, dropped triggers, repartitioning, rename. |

`TableDesigner.validate()` already checks everything the descriptors express:
- names and duplicates;
- types and parameters (values are never clamped);
- attributes, `requires` and `filter_by`;
- defaults, computed columns and comments;
- index columns, types, prefix lengths, included columns and filters;
- foreign key pairs, actions and referenced columns;
- trigger timings, events and bodies;
- partitioning input, settings, counts and definitions.

Issues are `{path, message}`, and the editor shows each one at its field:

| Path | Field |
| --- | --- |
| `name`, `comment` | Table header fields. |
| `options.<id>` | A table option. |
| `columns.<id>.<field>` | One field of one column. |
| `indexes.<id>.columns` | One index's columns. |
| `foreignKeys.<id>.referencedTable` | One foreign key's referenced table. |
| `triggers.<id>.body` | One trigger's body. |
| `partitioning.settings.<id>` | One partitioning setting. |
| `partitioning.partitions.<id>.values` | One partition's values. |

## Adding a designer to another engine

1. Write `backend/app/plugins/<engine>_designer.py` with a `TableDesigner` subclass.
   - Connector files are loaded one by one, so shared helpers live in `app/plugins/`.
   - Declare only what the engine supports; a missing descriptor hides its section.
2. In `backend/plugins/<engine>_connector.py`:
   - Construct the designer with a buffered query function and the driver's error class.
   - Return it from `table_designer()`, and set `sql_dialect` if an existing explorer dialect fits.
   - A new dialect (PostgreSQL, SQLite, Oracle, DuckDB …) is a new entry in `web/src/sql/dialects.ts`. It covers quoting, the explorer's statements, and script splitting. The designer itself needs no front-end change.
3. Implement `read_table` and `alter_table` to offer Alter Table, and set `alter=True`.
   - Use `origin` for names the server generated.
   - Report what cannot change in place through `validate_changes`.
4. Test it the way `backend/tests/test_table_designer.py` and `test_table_alter.py` do:
   - catalogs per version;
   - CREATE for every section;
   - quoting of hostile names;
   - reading a table back;
   - a read table plans no change;
   - ALTER statements and warnings.
   - Add opt-in live tests to `test_live_database.py`.

`tests/table-designer.test.tsx` registers a fake "AcmeDB" plugin whose GEOHASH type appears in the shared picker, and
`AcmeDesigner` in the backend tests goes through the real API (create, definition, alter, rename, DDL, references).

## Shipped designers

| | MySQL / MariaDB (`mysql_designer.py`) | SQL Server (`sqlserver_designer.py`) |
| --- | --- | --- |
| Discovery | `VERSION()`, `sql_mode`, engines, character sets, collations (grouped by character set), server defaults | Version, edition, engine edition, database collation, filegroups (incl. memory-optimized), alias types, all collations, `TYPE_ID('json')` / `TYPE_ID('vector')` |
| Version gates | Display widths, UNSIGNED on non-integers and the BINARY flag only before 8.0.17 (and on MariaDB); ZEROFILL deprecated from 8.0.17; fractional seconds 5.6.4; JSON 5.7.8 / MariaDB 10.2.7; generated columns 5.7.6; SRID 8.0.3; expression defaults 8.0.13 / MariaDB 10.2.1; DESC indexes 8.0 / MariaDB 10.8 | DATA_COMPRESSION from 2016 SP1 or Enterprise/Azure editions; temporal tables from 2016; memory-optimized tables when the database has a memory-optimized filegroup; JSON and VECTOR only when the server reports the type (SQL Server 2025, Azure SQL); 32 index key columns from 2016 |
| Sections | Columns, Indexes (BTREE with prefixes and DESC, FULLTEXT, SPATIAL, comments), Foreign Keys, Triggers (one event, FOR EACH ROW), Partitioning (RANGE, RANGE COLUMNS, LIST, LIST COLUMNS, HASH, LINEAR HASH, KEY, LINEAR KEY; alter and remove), Options (engine, character set, collation, row format, AUTO_INCREMENT) | Columns, Indexes (clustered and nonclustered, included columns, filters, UNIQUE constraints vs. unique indexes), Foreign Keys, Triggers (AFTER / INSTEAD OF, several events), Partitioning (RANGE LEFT/RIGHT through a partition function and scheme; new tables only), Options (filegroup, compression, system versioning with period columns and history table, memory-optimized with durability) |
| Alter | Separate ALTER statements in a safe order: drop keys, drop triggers, drop indexes and columns, CHANGE columns, ADD columns with FIRST/AFTER, MODIFY moved columns (fewest moves), keys and indexes, options, add foreign keys, partitioning, create triggers, RENAME TABLE | Constraint-aware: DROP CONSTRAINT for UNIQUE constraints and keys, DROP INDEX for indexes, `sp_rename` for columns and tables, default constraints dropped and re-added by name, ALTER COLUMN, REBUILD for compression, extended properties added, updated or dropped for comments |
| Literals | Backslashes doubled unless `NO_BACKSLASH_ESCAPES`; ENUM/SET members checked; BIT as `b'…'` | `N'…'` for national types, `0x…` binaries, GUIDs checked |
| Script | `DELIMITER $$` when a statement contains `;` | Batches separated by `GO` |
