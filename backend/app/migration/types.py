"""Data type conversion between dialects, as a registry of rules per (source dialect, target dialect, source type).

Every rule returns the target type with what the conversion means: a possible loss of data, a need for review, or no
equivalent at all. Rules are candidates checked against the target server's own catalog (version-dependent types such
as JSON), never applied blindly. New engines add their rules with :func:`rule` without touching the conversion code.
"""

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from app.plugins.table_designer import Capabilities, ColumnDraft


@dataclass(frozen=True)
class Finding:
    severity: str  # "info", "warning" or "error"
    message: str


@dataclass
class TypeResult:
    type_id: str | None
    params: dict[str, Any] = field(default_factory=dict)
    findings: list[Finding] = field(default_factory=list)
    lossy: bool = False
    review: bool = False
    #: No usable target type: the column must be changed by hand or its table excluded.
    unsupported: bool = False
    #: Column attributes the target type needs, such as UNSIGNED for SQL Server's 0-255 TINYINT.
    attributes: dict[str, Any] = field(default_factory=dict)

    def note(self, message: str, *, lossy: bool = False, review: bool = False) -> "TypeResult":
        self.lossy |= lossy
        self.review |= review or lossy
        self.findings.append(Finding("warning" if lossy or review else "info", message))
        return self


Rule = Callable[[ColumnDraft, Capabilities], TypeResult]
_RULES: dict[tuple[str, str], dict[str, Rule]] = {}


def rule(source: str, target: str, *type_ids: str) -> Callable[[Rule], Rule]:
    """Register ``function`` as the conversion of ``type_ids`` from dialect ``source`` to dialect ``target``."""
    def register(function: Rule) -> Rule:
        table = _RULES.setdefault((source, target), {})
        for type_id in type_ids:
            table[type_id] = function
        return function
    return register


def has_type(capabilities: Capabilities, type_id: str) -> bool:
    return capabilities.data_type(type_id) is not None


def convert_type(source: str, target: str, column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    """The target type of ``column``. Same-dialect columns keep their type when the target server has it."""
    if column.type_id is None:
        return TypeResult(None, review=True, findings=[Finding("info", "Computed column: its type follows from the expression.")]) \
            if column.computed else TypeResult(None, unsupported=True, findings=[Finding("error", "The source type could not be read.")])
    if source == target:
        if has_type(capabilities, column.type_id):
            return TypeResult(column.type_id, dict(column.params))
        fallback = _RULES.get((source, target), {}).get(column.type_id)
        if fallback:
            return fallback(column, capabilities)
        return TypeResult(None, unsupported=True,
                          findings=[Finding("error", f"The target server has no {column.type_id.upper()} type. Choose another type.")])
    if column.type_id.startswith("alias:"):
        return TypeResult(None, unsupported=True, findings=[Finding("error", f"{column.type_id[6:]} is a user-defined type. Choose the target type.")])
    function = _RULES.get((source, target), {}).get(column.type_id)
    if function is None:
        return TypeResult(None, unsupported=True,
                          findings=[Finding("error", f"{column.type_id.upper()} has no equivalent on the target. Choose a type or exclude the table.")])
    return function(column, capabilities)


def _int(value: Any, fallback: int) -> int:
    return value if isinstance(value, int) else fallback


# -- same dialect: types an older or different server lacks ------------------------------------------------------------

@rule("mysql", "mysql", "json")
def _json_without_json(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("longtext").note("The target server has no JSON type; stored as LONGTEXT without JSON validation.", review=True)


# -- MySQL → SQL Server ------------------------------------------------------------------------------------------------

def _unsigned(column: ColumnDraft) -> bool:
    return bool(column.attributes.get("unsigned") or column.attributes.get("zerofill"))


@rule("mysql", "tsql", "tinyint")
def _my_tinyint(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    if _unsigned(column):
        return TypeResult("tinyint")
    if column.params.get("width") == 1:
        return TypeResult("smallint").note("TINYINT(1) is often used as a boolean; it becomes SMALLINT to keep negative values. "
                                           "Change it to BIT if it only holds 0 and 1.", review=True)
    return TypeResult("smallint").note("SQL Server's TINYINT is 0-255, so signed TINYINT becomes SMALLINT.")


@rule("mysql", "tsql", "smallint")
def _my_smallint(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("int") if _unsigned(column) else TypeResult("smallint")


@rule("mysql", "tsql", "mediumint")
def _my_mediumint(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("int")


@rule("mysql", "tsql", "int")
def _my_int(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("bigint").note("INT UNSIGNED becomes BIGINT to keep its range.") if _unsigned(column) else TypeResult("int")


@rule("mysql", "tsql", "bigint")
def _my_bigint(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    if _unsigned(column):
        return TypeResult("decimal", {"precision": 20, "scale": 0}).note("BIGINT UNSIGNED becomes DECIMAL(20,0) to keep its range.")
    return TypeResult("bigint")


@rule("mysql", "tsql", "decimal")
def _my_decimal(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    precision, scale = _int(column.params.get("precision"), 10), _int(column.params.get("scale"), 0)
    if precision <= 38:
        result = TypeResult("decimal", {"precision": precision, "scale": scale})
    else:
        result = TypeResult("decimal", {"precision": 38, "scale": min(scale, 38)}).note(
            f"DECIMAL({precision},{scale}) exceeds SQL Server's precision of 38; values with more digits cannot be stored.", lossy=True)
    if _unsigned(column):
        result.note("UNSIGNED is dropped; negative values are no longer rejected.")
    return result


@rule("mysql", "tsql", "float")
def _my_float(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    precision = _int(column.params.get("precision"), 0)
    return TypeResult("float", {"precision": 53}) if precision > 24 else TypeResult("real")


@rule("mysql", "tsql", "double")
def _my_double(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("float", {"precision": 53})


@rule("mysql", "tsql", "boolean")
def _my_boolean(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("bit")


@rule("mysql", "tsql", "bit")
def _my_bit(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    length = _int(column.params.get("length"), 1)
    if length == 1:
        return TypeResult("bit")
    return TypeResult("binary", {"length": (length + 7) // 8}).note(f"BIT({length}) becomes BINARY({(length + 7) // 8}); bit arithmetic differs.",
                                                                    review=True)


def _characters(type_id: str, length: int, maximum: int) -> TypeResult:
    return TypeResult(type_id, {"length": length}) if length <= maximum else TypeResult(type_id, {"length": "MAX"})


@rule("mysql", "tsql", "char", "nchar")
def _my_char(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return _characters("nchar", _int(column.params.get("length"), 1), 4000)


@rule("mysql", "tsql", "varchar", "nvarchar")
def _my_varchar(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return _characters("nvarchar", _int(column.params.get("length"), 255), 4000)


@rule("mysql", "tsql", "tinytext")
def _my_tinytext(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("nvarchar", {"length": 255})


@rule("mysql", "tsql", "text", "mediumtext")
def _my_text(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("nvarchar", {"length": "MAX"})


@rule("mysql", "tsql", "longtext")
def _my_longtext(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("nvarchar", {"length": "MAX"}).note("LONGTEXT holds up to 4 GB; NVARCHAR(MAX) up to 2 GB.", lossy=True)


@rule("mysql", "tsql", "json")
def _my_json(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    if has_type(capabilities, "json"):
        return TypeResult("json")
    return TypeResult("nvarchar", {"length": "MAX"}).note("This SQL Server version has no JSON type: stored as NVARCHAR(MAX) without "
                                                          "validation. Add CHECK (ISJSON(column) = 1) if documents must stay valid.", review=True)


@rule("mysql", "tsql", "enum")
def _my_enum(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    values = [str(value) for value in column.params.get("values") or []]
    length = max((len(value) for value in values), default=1)
    return TypeResult("nvarchar", {"length": max(length, 1)}).note("ENUM becomes NVARCHAR with a CHECK constraint on its values; "
                                                                   "ENUM index numbers and sort order are not kept.")


@rule("mysql", "tsql", "set")
def _my_set(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    values = [str(value) for value in column.params.get("values") or []]
    length = sum(len(value) for value in values) + max(len(values) - 1, 0)
    return TypeResult("nvarchar", {"length": max(min(length, 4000), 1)}).note(
        "SET becomes a comma-separated NVARCHAR; membership is no longer enforced.", review=True)


@rule("mysql", "tsql", "binary")
def _my_binary(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("binary", {"length": max(_int(column.params.get("length"), 1), 1)})


@rule("mysql", "tsql", "varbinary")
def _my_varbinary(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    length = _int(column.params.get("length"), 255)
    return TypeResult("varbinary", {"length": length if 1 <= length <= 8000 else "MAX"})


@rule("mysql", "tsql", "tinyblob")
def _my_tinyblob(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("varbinary", {"length": 255})


@rule("mysql", "tsql", "blob", "mediumblob")
def _my_blob(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("varbinary", {"length": "MAX"})


@rule("mysql", "tsql", "longblob")
def _my_longblob(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("varbinary", {"length": "MAX"}).note("LONGBLOB holds up to 4 GB; VARBINARY(MAX) up to 2 GB.", lossy=True)


@rule("mysql", "tsql", "date")
def _my_date(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("date").note("MySQL zero dates (0000-00-00) cannot be stored.", review=True)


@rule("mysql", "tsql", "time")
def _my_time(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("time", {"precision": _int(column.params.get("fsp"), 0)}).note(
        "MySQL TIME is a duration (-838:59:59 to 838:59:59); SQL Server TIME is a time of day (00:00 to 23:59:59).", lossy=True)


@rule("mysql", "tsql", "datetime")
def _my_datetime(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("datetime2", {"precision": _int(column.params.get("fsp"), 0)})


@rule("mysql", "tsql", "timestamp")
def _my_timestamp(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("datetime2", {"precision": _int(column.params.get("fsp"), 0)}).note(
        "MySQL TIMESTAMP is stored in UTC and shown in the session time zone; DATETIME2 has no time zone. Values are copied as the "
        "source session shows them.", review=True)


@rule("mysql", "tsql", "year")
def _my_year(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("smallint")


@rule("mysql", "tsql", "geometry", "point", "linestring", "polygon", "multipoint", "multilinestring", "multipolygon", "geometrycollection")
def _my_spatial(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("geometry").note("Spatial values are copied as WKB with their SRID; geographic SRIDs (such as 4326) are planar GEOMETRY on the target, so review distance and area calculations.", review=True)


# -- SQL Server → MySQL ------------------------------------------------------------------------------------------------

def _mysql_text(length: Any, fixed: bool, unicode: bool) -> TypeResult:
    if length == "MAX":
        return TypeResult("longtext")
    length = _int(length, 1 if fixed else 255)
    if fixed and length <= 255:
        return TypeResult("char", {"length": length})
    result = TypeResult("varchar", {"length": length})
    if fixed:
        result.note(f"CHAR({length}) exceeds MySQL's CHAR limit of 255 and becomes VARCHAR({length}); trailing spaces are kept.")
    return result


@rule("tsql", "mysql", "tinyint")
def _ms_tinyint(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("tinyint", attributes={"unsigned": True}).note("SQL Server TINYINT is unsigned (0-255); the column gets UNSIGNED.")


@rule("tsql", "mysql", "smallint", "int", "bigint")
def _ms_integer(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult(column.type_id)


@rule("tsql", "mysql", "bit")
def _ms_bit(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    if has_type(capabilities, "boolean"):
        return TypeResult("boolean")
    return TypeResult("tinyint", {"width": 1})


@rule("tsql", "mysql", "decimal", "numeric")
def _ms_decimal(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("decimal", {"precision": _int(column.params.get("precision"), 18), "scale": _int(column.params.get("scale"), 0)})


@rule("tsql", "mysql", "float")
def _ms_float(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("float") if _int(column.params.get("precision"), 53) <= 24 else TypeResult("double")


@rule("tsql", "mysql", "real")
def _ms_real(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("float")


@rule("tsql", "mysql", "money")
def _ms_money(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("decimal", {"precision": 19, "scale": 4})


@rule("tsql", "mysql", "smallmoney")
def _ms_smallmoney(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("decimal", {"precision": 10, "scale": 4})


@rule("tsql", "mysql", "char", "nchar")
def _ms_char(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return _mysql_text(column.params.get("length"), True, column.type_id == "nchar")


@rule("tsql", "mysql", "varchar", "nvarchar")
def _ms_varchar(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return _mysql_text(column.params.get("length"), False, column.type_id == "nvarchar")


@rule("tsql", "mysql", "text", "ntext", "xml")
def _ms_text(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    result = TypeResult("longtext")
    if column.type_id == "xml":
        result.note("XML becomes LONGTEXT; XML validation and XML methods are lost.", review=True)
    return result


@rule("tsql", "mysql", "binary")
def _ms_binary(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    length = _int(column.params.get("length"), 1)
    return TypeResult("binary", {"length": length}) if length <= 255 else TypeResult("varbinary", {"length": length}).note(
        f"BINARY({length}) exceeds MySQL's BINARY limit of 255 and becomes VARBINARY({length}).")


@rule("tsql", "mysql", "varbinary")
def _ms_varbinary(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    length = column.params.get("length")
    return TypeResult("longblob") if length == "MAX" else TypeResult("varbinary", {"length": _int(length, 50)})


@rule("tsql", "mysql", "image")
def _ms_image(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("longblob")


@rule("tsql", "mysql", "date")
def _ms_date(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("date")


@rule("tsql", "mysql", "time")
def _ms_time(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    precision = _int(column.params.get("precision"), 7)
    result = TypeResult("time", {"fsp": min(precision, 6)})
    if precision > 6:
        result.note(f"TIME({precision}) keeps only 6 fractional digits in MySQL.", lossy=True)
    return result


@rule("tsql", "mysql", "datetime")
def _ms_datetime(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("datetime", {"fsp": 3})


@rule("tsql", "mysql", "smalldatetime")
def _ms_smalldatetime(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("datetime", {"fsp": 0})


@rule("tsql", "mysql", "datetime2")
def _ms_datetime2(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    precision = _int(column.params.get("precision"), 7)
    result = TypeResult("datetime", {"fsp": min(precision, 6)})
    if precision > 6:
        result.note(f"DATETIME2({precision}) becomes DATETIME(6); the seventh fractional digit is lost.", lossy=True)
    return result


@rule("tsql", "mysql", "datetimeoffset")
def _ms_datetimeoffset(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    precision = _int(column.params.get("precision"), 7)
    return TypeResult("datetime", {"fsp": min(precision, 6)}).note(
        "DATETIMEOFFSET becomes DATETIME: the time zone offset is lost. Convert values to UTC if they must stay comparable.", lossy=True)


@rule("tsql", "mysql", "uniqueidentifier")
def _ms_uniqueidentifier(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("char", {"length": 36}).note("UNIQUEIDENTIFIER becomes CHAR(36) holding the text form of the GUID.")


@rule("tsql", "mysql", "rowversion")
def _ms_rowversion(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("binary", {"length": 8}).note("ROWVERSION becomes BINARY(8); MySQL does not generate row versions.", review=True)


@rule("tsql", "mysql", "json")
def _ms_json(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("json") if has_type(capabilities, "json") else TypeResult("longtext").note("Stored as LONGTEXT without JSON validation.",
                                                                                                  review=True)


@rule("tsql", "mysql", "geometry")
def _ms_geometry(column: ColumnDraft, capabilities: Capabilities) -> TypeResult:
    return TypeResult("geometry").note("Spatial values are copied as WKB with their SRID; geographic SRIDs (such as 4326) are planar GEOMETRY on the target, so review distance and area calculations.", review=True)
