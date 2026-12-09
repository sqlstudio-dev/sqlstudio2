"""Read the Oracle schema tree from the catalog visible to the connected login."""

from typing import Any

from app.plugins.base import MetadataPage, MetadataRequest, UnsupportedCapabilityError, like_pattern
from app.plugins.sql_administration import SqlCatalog


def metadata(connection: Any, request: MetadataRequest) -> MetadataPage:
    params: dict[str, Any] = {"pattern": like_pattern(request.filter), "skip_rows": request.offset,
                              "take_rows": request.limit + 1}
    kind = request.kind
    if kind != "schemas":
        params["owner"] = request.schema
    if kind in {"columns", "indexes", "foreignKeys", "triggers"}:
        params["table_name"] = request.table

    if kind == "schemas":
        query = "SELECT username FROM all_users"
        name = "username"
        keys = ("name",)
    elif kind in {"tables", "views", "procedures", "functions"}:
        params["object_type"] = {"tables": "TABLE", "views": "VIEW", "procedures": "PROCEDURE", "functions": "FUNCTION"}[kind]
        query = ("SELECT DISTINCT object_name FROM all_objects WHERE owner = :owner "
                 "AND object_type = :object_type AND subobject_name IS NULL")
        name = "object_name"
        keys = ("name",)
    elif kind == "columns":
        query = """
            SELECT c.column_name, c.data_type, c.nullable, c.data_default, m.comments,
                   CASE WHEN EXISTS (
                     SELECT 1 FROM all_constraints k JOIN all_cons_columns kc
                     ON kc.owner = k.owner AND kc.constraint_name = k.constraint_name
                     WHERE k.owner = c.owner AND k.table_name = c.table_name
                       AND k.constraint_type = 'P' AND kc.column_name = c.column_name
                   ) THEN 'PRI' END, c.identity_column, c.virtual_column
            FROM all_tab_cols c LEFT JOIN all_col_comments m
              ON m.owner = c.owner AND m.table_name = c.table_name AND m.column_name = c.column_name
            WHERE c.owner = :owner AND c.table_name = :table_name AND c.hidden_column = 'NO'"""
        name = "c.column_name"
        keys = ("name", "type", "nullable", "defaultValue", "comment", "columnKey", "identity", "virtual")
    elif kind == "triggers":
        query = ("SELECT trigger_name, trigger_type, triggering_event FROM all_triggers "
                 "WHERE table_owner = :owner AND table_name = :table_name")
        name = "trigger_name"
        keys = ("name", "timing", "event")
    elif kind in {"indexes", "foreignKeys"}:
        return _key_metadata(connection, request, params)
    else:
        raise UnsupportedCapabilityError(f"Unknown Oracle metadata level {kind}.")

    predicate = "WHERE" if kind == "schemas" else "AND"
    order = "c.column_id" if kind == "columns" else name
    sql = (f"{query} {predicate} UPPER({name}) LIKE UPPER(:pattern) ESCAPE '!' ORDER BY {order} "
           "OFFSET :skip_rows ROWS FETCH NEXT :take_rows ROWS ONLY")
    rows = SqlCatalog.rows(connection, sql, params)
    items = [dict(zip(keys, row)) for row in rows[:request.limit]]
    if kind == "columns":
        for item in items:
            identity, virtual = item.pop("identity"), item.pop("virtual")
            item.update(nullable="YES" if item["nullable"] == "Y" else "NO",
                        comment=item["comment"] or "", columnKey=item["columnKey"] or "",
                        extra="IDENTITY" if identity == "YES" else "VIRTUAL" if virtual == "YES" else "")
    return MetadataPage(items, len(rows) > request.limit)


def _key_metadata(connection: Any, request: MetadataRequest, params: dict[str, Any]) -> MetadataPage:
    # Page key names before joining columns so a composite key never spans two pages.
    if request.kind == "indexes":
        parents = """SELECT owner, index_name, index_type, uniqueness FROM all_indexes
                     WHERE table_owner = :owner AND table_name = :table_name"""
        name = "index_name"
        children = """
            SELECT p.index_name, p.index_type, p.uniqueness, c.column_name,
                   CASE WHEN EXISTS (SELECT 1 FROM all_constraints k WHERE k.index_owner = p.owner
                     AND k.index_name = p.index_name AND k.constraint_type = 'P') THEN 1 ELSE 0 END
            FROM page_keys p JOIN all_ind_columns c ON c.index_owner = p.owner AND c.index_name = p.index_name
            ORDER BY p.index_name, c.column_position"""
    else:
        parents = """SELECT owner, constraint_name, r_owner, r_constraint_name, delete_rule FROM all_constraints
                     WHERE owner = :owner AND table_name = :table_name AND constraint_type = 'R'"""
        name = "constraint_name"
        children = """
            SELECT p.constraint_name, c.column_name, p.r_owner, r.table_name, rc.column_name, p.delete_rule
            FROM page_keys p JOIN all_cons_columns c ON c.owner = p.owner AND c.constraint_name = p.constraint_name
            LEFT JOIN all_constraints r ON r.owner = p.r_owner AND r.constraint_name = p.r_constraint_name
            LEFT JOIN all_cons_columns rc ON rc.owner = r.owner AND rc.constraint_name = r.constraint_name AND rc.position = c.position
            ORDER BY p.constraint_name, c.position"""
    sql = (f"WITH page_keys AS ({parents} AND UPPER({name}) LIKE UPPER(:pattern) ESCAPE '!' ORDER BY {name} "
           f"OFFSET :skip_rows ROWS FETCH NEXT :take_rows ROWS ONLY) {children}")
    grouped: dict[str, dict[str, Any]] = {}
    for row in SqlCatalog.rows(connection, sql, params):
        if request.kind == "indexes":
            key, index_type, uniqueness, column, primary = row
            item = grouped.setdefault(key, dict(name=key, indexType=index_type, unique=uniqueness == "UNIQUE",
                                                primary=bool(primary), columns=[]))
        else:
            key, column, owner, table, referenced, rule = row
            item = grouped.setdefault(key, dict(name=key, referencedSchema=owner, referencedTable=table or "",
                                                referencedColumns=[], onDelete=rule, onUpdate="NO ACTION", columns=[]))
            if referenced is not None:
                item["referencedColumns"].append(referenced)
        item["columns"].append(column)
    return MetadataPage(list(grouped.values())[:request.limit], len(grouped) > request.limit)
