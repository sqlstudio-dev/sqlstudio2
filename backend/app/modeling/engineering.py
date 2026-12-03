"""Validate a whole offline model and build its forward engineering script."""

from collections import defaultdict
from dataclasses import dataclass, replace
from heapq import heapify, heappop, heappush
from typing import Any, Literal

from app.modeling.model_file import ModelDocument, ModelTable
from app.plugins.table_designer import DesignerContext, TableDesigner, TableDraft
from app.plugins.table_diff import diff_tables

TableName = tuple[str, str]


@dataclass(frozen=True)
class ModelIssue:
    severity: Literal["error"]
    objectId: str
    objectName: str
    path: str
    message: str


def _creation_order(dependencies: dict[TableName, set[TableName]]) -> list[TableName]:
    """Topological order where possible, then a stable order for nodes blocked by cycles."""
    dependents: dict[TableName, list[TableName]] = defaultdict(list)
    remaining = {name: len(required) for name, required in dependencies.items()}
    for name, required in dependencies.items():
        for parent in required:
            dependents[parent].append(name)
    ready = [name for name, count in remaining.items() if not count]
    heapify(ready)
    ordered = []
    while ready:
        name = heappop(ready)
        ordered.append(name)
        del remaining[name]
        for child in dependents[name]:
            remaining[child] -= 1
            if not remaining[child]:
                heappush(ready, child)
    return ordered + sorted(remaining)


def engineer_model(document: ModelDocument, designer: TableDesigner, context: DesignerContext,
                   generate_sql: bool) -> dict[str, Any]:
    """Validate against the model's target plugin. This service owns no database session."""
    capabilities = designer.capabilities(context)
    issues: list[ModelIssue] = []
    tables: dict[TableName, tuple[ModelTable, TableDraft]] = {}
    drafts: list[tuple[ModelTable, TableDraft]] = []
    schema_names = {schema.name for schema in document.schemas}

    def normalized(name: str) -> str:
        return name.casefold() if capabilities.case_insensitive_names else name

    def identity(schema: str, table: str) -> TableName:
        return normalized(schema), normalized(table)

    if document.model.defaultSchema not in schema_names:
        issues.append(ModelIssue("error", document.model.id, document.model.name, "defaultSchema", "The default schema is missing."))
    for schema in document.schemas:
        if problem := designer.identifier_problem(schema.name, capabilities, "schema"):
            issues.append(ModelIssue("error", schema.id, schema.name, "name", problem))
        for table in schema.tables:
            draft = table.definition.to_draft()
            drafts.append((table, draft))
            label = f"{schema.name}.{draft.name}"
            if draft.schema != schema.name:
                issues.append(ModelIssue("error", table.id, label, "schema", "The table definition does not match its containing schema."))
            key = identity(schema.name, draft.name)
            if key in tables:
                issues.append(ModelIssue("error", table.id, label, "name", "Another table already has this name in the schema."))
            else:
                tables[key] = (table, draft)

    known_columns = designer.model_references(capabilities, (draft for _, draft in drafts))
    references = dict(known_columns)
    dependencies: dict[TableName, set[TableName]] = {name: set() for name in tables}
    for table, draft in drafts:
        label = f"{draft.schema}.{draft.name}"
        name = identity(draft.schema, draft.name)
        for key in draft.foreign_keys:
            schema = key.referenced_schema or draft.schema
            target_name = identity(schema, key.referenced_table)
            path = f"foreignKeys.{key.id}"
            target = tables.get(target_name)
            if target is None:
                issues.append(ModelIssue("error", table.id, label, f"{path}.referencedTable",
                                         f"The referenced table {schema}.{key.referenced_table} is missing from this model."))
                continue
            remote = target[1]
            references[(schema, key.referenced_table)] = known_columns[(remote.schema, remote.name)]
            if problem := designer.model_foreign_key_problem(draft, key, remote, capabilities):
                issues.append(ModelIssue("error", table.id, label, f"{path}.columns", problem))
            if name in dependencies and name != target_name:
                dependencies[name].add(target_name)
        issues.extend(ModelIssue("error", table.id, label, issue.path, issue.message)
                      for issue in designer.validate(context, draft, references))

    warnings = list(capabilities.warnings)
    warnings.append("Offline validation cannot check server permissions, installed options, or existing database objects.")
    for _, draft in drafts:
        notes = draft.origin.get("notes")
        if isinstance(notes, list):
            warnings.extend(f"{draft.schema}.{draft.name}: {note}" for note in notes if isinstance(note, str))
    statements: list[str] = []
    if generate_sql and not issues:
        statements.extend(designer.create_model_schema(context, name) for name in sorted(schema_names, key=normalized))
        deferred_keys: list[str] = []
        deferred_triggers: list[str] = []
        created: set[TableName] = set()
        for name in _creation_order(dependencies):
            _, draft = tables[name]
            inline = tuple(key for key in draft.foreign_keys if identity(key.referenced_schema or draft.schema, key.referenced_table) in created)
            base = replace(draft, foreign_keys=inline, triggers=())
            keys_added = replace(draft, triggers=())
            statements.extend(designer.create_table(context, capabilities, base))
            if base.foreign_keys != keys_added.foreign_keys:
                deferred_keys.extend(designer.alter_table(context, capabilities, diff_tables(base, keys_added)))
            if draft.triggers:
                deferred_triggers.extend(designer.alter_table(context, capabilities, diff_tables(keys_added, draft)))
            created.add(name)
        statements.extend(deferred_keys)
        statements.extend(deferred_triggers)

    return {"issues": issues, "warnings": warnings, "tableCount": len(drafts),
            "script": designer.script(statements) if statements else ""}
