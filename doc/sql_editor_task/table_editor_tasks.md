# SQL Studio — Task: Visual Table Designer and Database Plugin Type Registry

## Objective
Implement a production-ready Create Table wizard/editor in `ext/endless.editor`, inspired by the supplied MySQL Workbench screenshots. The editor must support spreadsheet-style column creation and database-specific data types supplied by the active connection's database plugin. Design it for MySQL and Microsoft SQL Server initially, without hardcoding either dialect into the shared UI.

## 1. Inspect existing architecture
- Locate the schema explorer, connection abstraction, database plugin interfaces, SQL execution service, tab manager, theme and existing editor components.
- Reuse the existing architecture and components; extend interfaces rather than creating parallel connection or execution systems.
- Implement the editor in separate modules, not inside the main application component. Preserve existing behavior and unrelated changes.

## 2. Entry points and editor layout
- Right-click the Tables folder under a schema → **Create Table…**. Open a new workspace tab, e.g. `new_table — Table`.
- Optionally expose Create Table from the schema context menu. Existing tables may use the same component in Alter mode only if implemented with a separate safe migration workflow; Alter support is not required for this task.
- Bind the draft to the originating connection, database/catalog and schema; switching active connections must never change its target.
- Header: table name, target schema, comment, and plugin-supported table properties (MySQL: engine, character set, collation; SQL Server: applicable options only).
- Main area: editable column grid; lower area: selected-column details; tabs: Columns, Indexes, Foreign Keys, Triggers, Partitioning, Options. Show only supported sections; do not present nonfunctional tabs. For sections outside this task, omit or clearly mark unavailable without pretending they work.
- Footer: Preview SQL, Apply, Revert/Reset. Integrate execution results into the existing Output panel.
- Match SQL Studio's existing theme, keyboard navigation, density, splitters and tab conventions. Support light/dark themes and accessible focus indicators.

## 3. Spreadsheet-style column creation (mandatory)
The screenshot's column grid is the primary interaction model. Always display exactly one trailing empty insertion row, including when there are no columns.

- Clicking any editable cell in that row starts a new column draft, focuses the clicked editor and preserves all existing rows. Typing in the name cell or choosing a type commits the row once, then appends another empty insertion row. Merely clicking and leaving a blank row must not create an invalid persistent column.
- If a type is chosen first, keep the incomplete draft visible and require a name before Apply. Use a plugin-provided default type when a name is entered first, if available.
- Enter commits the current cell; Tab/Shift+Tab moves between editable cells; Escape cancels the cell edit; keyboard navigation must also reach the insertion row. Never insert duplicate rows on blur plus Enter.
- Support editing, deleting (with confirmation where dependent constraints exist), and reordering columns. Use stable IDs independent of names or row positions.
- Grid fields: Column Name, Data Type, Primary Key, Not Null, Unique, Default/Expression, plus dialect-specific flags. MySQL may expose PK, NN, UQ, B (where valid), UN, ZF (legacy/version-dependent), AI and G. SQL Server exposes relevant attributes such as IDENTITY and computed columns rather than MySQL-specific flags.
- Selected-column details include type parameters, default kind, comments and supported attributes. Keep details and grid synchronized through one draft model.
- Allow multiple primary-key columns, representing a composite key; do not generate independent primary-key constraints.

## 4. Database plugin contract — mandatory architectural requirement
Every relational database plugin supporting table creation must declare its available data types and table-design capabilities. The shared editor must obtain these from the plugin associated with the connection, not from a global MySQL list or UI switch statement.

Adapt the following illustrative contract to the existing language and plugin ABI (names are suggestions):

```ts
interface DataTypeDescriptor {
  id: string;
  sqlName: string;
  aliases?: string[];
  category: string;
  parameters: TypeParameterDescriptor[];
  supportedAttributes: string[];
  deprecated?: boolean;
  description?: string;
}
interface TypeParameterDescriptor {
  id: string;
  kind: 'integer' | 'string' | 'enum-list' | 'choice';
  required: boolean;
  min?: number;
  max?: number;
  defaultValue?: unknown;
  choices?: string[];
}
interface TableDesignerProvider {
  getCapabilities(context: DatabaseContext): Promise<TableDesignerCapabilities>;
  getDataTypes(context: DatabaseContext): Promise<DataTypeDescriptor[]>;
  validateTable(context: DatabaseContext, draft: TableDraft): Promise<ValidationIssue[]>;
  generateCreateTable(context: DatabaseContext, draft: TableDraft): Promise<SqlPlan>;
}
```

- Resolve types by plugin, server version, edition and connection capabilities. Cache safely per relevant server/connection context and invalidate when capabilities change. Do not mix types across connections.
- Allow plugin registration to declare static descriptors plus optional server-specific discovery (e.g. SQL Server user-defined alias types), with graceful permission-error handling.
- Define plugin-provided table/column attributes, default type, supported constraints, identifier quoting, and validation rules. Use typed parameter values, not string concatenation in UI components.
- Make provider optional for existing plugins that cannot create tables; show an explicit unsupported message rather than defaulting to MySQL.
- Document how a new database plugin registers its type catalog and DDL provider. Add a fake third dialect in tests to prove no shared UI changes are necessary.

## 5. Data-type dropdown and initial catalogs
Use a searchable editable combobox with grouped categories and keyboard selection. Selecting a type with parameters opens inline parameter editing or focuses a parameter field. For example, selecting VARCHAR permits entering 45, displaying `VARCHAR(45)`. Preserve explicit parameters when valid; never silently truncate values. Use plugin validation for limits and combinations. No separator row is selectable.

### MySQL plugin
Initial catalog should cover supported server versions and include:
- Integer: TINYINT, SMALLINT, MEDIUMINT, INT/INTEGER, BIGINT.
- Numeric: DECIMAL/NUMERIC(p,s), FLOAT, DOUBLE, BIT(n), BOOLEAN/BOOL (aliases where supported).
- Strings: CHAR(n), VARCHAR(n), NCHAR/NVARCHAR aliases where supported, TINYTEXT, TEXT, MEDIUMTEXT, LONGTEXT, ENUM(values), SET(values).
- Binary: BINARY(n), VARBINARY(n), TINYBLOB, BLOB, MEDIUMBLOB, LONGBLOB.
- Temporal: DATE, TIME, DATETIME, TIMESTAMP, YEAR; fractional precision where applicable.
- Other: JSON, GEOMETRY and supported spatial subtypes.
- Version-aware support for unsigned, auto increment, generated columns, legacy display widths, ZEROFILL and other deprecated attributes. Do not advertise obsolete syntax as universally supported.

### Microsoft SQL Server plugin
- Integer: TINYINT, SMALLINT, INT, BIGINT, BIT.
- Numeric: DECIMAL/NUMERIC(p,s), FLOAT(n), REAL, MONEY, SMALLMONEY.
- Strings: CHAR(n), VARCHAR(n/MAX), NCHAR(n), NVARCHAR(n/MAX); legacy TEXT/NTEXT only when appropriate.
- Binary: BINARY(n), VARBINARY(n/MAX), legacy IMAGE where appropriate.
- Temporal: DATE, TIME(p), DATETIME, DATETIME2(p), SMALLDATETIME, DATETIMEOFFSET(p).
- Other: UNIQUEIDENTIFIER, XML, SQL_VARIANT, ROWVERSION, supported spatial types, and other version-specific types when verified. TIMESTAMP is a legacy ROWVERSION synonym, not a date/time type.
- IDENTITY seed/increment, computed expressions, applicable collation and constraint support. Do not show MySQL ENUM, SET, UNSIGNED or AUTO_INCREMENT.

These catalogs are implementation starting points, not exhaustive server compatibility specifications. Verify exact syntax, parameter ranges, aliases and version gates against official database documentation and integration tests.

## 6. Draft validation and SQL generation
- Maintain an independent structured TableDraft with ordered columns and supported constraints/options. No server changes while editing.
- Validate missing/duplicate names (according to dialect rules), invalid type parameters, incompatible attributes, invalid defaults, generated/computed expressions and constraint references. Show field-level errors and disable Apply for invalid drafts.
- Distinguish no default, SQL NULL, literal default and SQL expression. Escape literals and identifiers in the dialect provider; keep intentional SQL expressions explicit.
- Generate dialect-specific DDL from the model. Quote identifiers correctly including schema/table/column names with spaces, reserved words or quote characters. Do not use the UI to assemble dialect-specific SQL.
- Preview generated SQL using the existing SQL editor (Monaco if already integrated). Apply must show the exact SQL and target connection before confirmation. If the preview is editable, clearly distinguish manual SQL execution from the structured draft workflow; read-only preview is the default recommendation.
- Execute via existing connection/execution services. Do not assume transactional DDL or automatic rollback across databases. If a multi-statement plan partially succeeds, report actual completed/failed operations and refresh metadata.
- On success refresh the targeted schema Tables node and select the new table if possible. On failure retain the draft and show the actual server error. Prevent double submission. Prompt before closing a dirty tab; Reset requires confirmation if changes exist.

## 7. Examples for integration tests
MySQL:
```sql
CREATE TABLE `app`.`customers` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(100) NOT NULL,
  `status` ENUM('active','inactive') NOT NULL DEFAULT 'active',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB;
```
SQL Server (target database already selected):
```sql
CREATE TABLE [dbo].[customers] (
  [id] BIGINT IDENTITY(1,1) NOT NULL,
  [name] NVARCHAR(100) NOT NULL,
  [created_at] DATETIME2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
  PRIMARY KEY ([id])
);
```
Examples illustrate dialect differences, not fixed generated output formatting.

## 8. Testing and acceptance criteria
- Empty table grid always has one insertion row; clicking, typing, selecting a type, Enter, Tab, Escape and blur work without duplicate columns.
- Type picker searches, groups, edits parameters and restores selected types; invalid lengths/precision and incompatible attributes produce errors.
- MySQL and SQL Server connections show different plugin-owned catalogs and attributes, including simultaneous tabs and connection switching.
- Third-party test plugin registers a new type and it appears without modifying the shared editor.
- Unit tests cover draft reducer/model, plugin contract, validators, quoting, literal defaults, composite keys, DDL generation and capability/version filtering.
- UI tests cover context-menu opening, insertion-row behavior, selection synchronization, row deletion/reordering, dirty state, preview and execution error handling.
- Integration tests create and inspect actual tables on supported MySQL and SQL Server instances, including permission failures and reserved identifiers; clean up only test-created objects. If live databases are unavailable, clearly report unexecuted tests rather than claiming success.
- Existing query editor, schema tree, connections and build pipelines continue to work. Run applicable lint, type checks, builds and tests.

## 9. Delivery
Provide working implementation, plugin interface documentation, updated plugin implementations, tests and a short summary of changed files and known limitations. No mock production metadata, placeholder buttons or hardcoded database type lists in the shared UI. Use the supplied screenshots as interaction/layout references, not as assets to embed in the UI.
