"""Dialect-aware handling of SQL text the migration copies: tokens, identifier quoting, qualified names and expressions.

Nothing here understands SQL semantics. It moves text between dialects only where that is mechanical (quotes, string
literals, a few equivalent functions) and says when it changed anything, so the caller can ask for a review.
"""

import re
from dataclasses import dataclass
from typing import Literal

Dialect = Literal["mysql", "tsql"]
TokenKind = Literal["space", "comment", "string", "identifier", "word", "number", "other"]


@dataclass(frozen=True)
class Token:
    kind: TokenKind
    text: str
    #: Identifier name without quotes; string content without quotes or prefix.
    value: str = ""
    #: ``N`` (T-SQL) or an ``_charset`` introducer (MySQL) in front of a string literal.
    prefix: str = ""


_WORD = re.compile(r"[A-Za-z_@#$\u0080-￿][\w@#$\u0080-￿]*")
_NUMBER = re.compile(r"(?:0x[0-9A-Fa-f]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)")


def _quoted(text: str, start: int, close: str, backslash: bool) -> int:
    """Index after the closing quote of a quoted run starting at ``start`` (doubling escapes; MySQL strings also ``\\``)."""
    index = start + 1
    while index < len(text):
        char = text[index]
        if backslash and char == "\\":
            index += 2
            continue
        if char == close:
            if index + 1 < len(text) and text[index + 1] == close:
                index += 2
                continue
            return index + 1
        index += 1
    raise ValueError("Unterminated quoted text.")


def _unquote_string(body: str, quote: str, backslash: bool) -> str:
    body = body.replace(quote * 2, quote)
    if not backslash:
        return body
    escapes = {"0": "\0", "n": "\n", "r": "\r", "t": "\t", "b": "\b", "Z": "\x1a", "\\": "\\", "'": "'", '"': '"', "%": "\\%", "_": "\\_"}
    return re.sub(r"\\(.)", lambda match: escapes.get(match.group(1), match.group(1)), body, flags=re.S)


def tokenize(text: str, dialect: Dialect) -> list[Token]:
    """Tokens of ``text``; joining their ``text`` gives ``text`` back. Raises ``ValueError`` on unterminated quotes."""
    tokens: list[Token] = []
    index = 0
    mysql = dialect == "mysql"
    while index < len(text):
        char = text[index]
        rest = text[index:]
        if char.isspace():
            end = index + len(rest) - len(rest.lstrip())
            tokens.append(Token("space", text[index:end]))
        elif rest.startswith("--") or (mysql and char == "#"):
            end = text.find("\n", index)
            end = len(text) if end < 0 else end
            tokens.append(Token("comment", text[index:end]))
        elif rest.startswith("/*"):
            end = text.find("*/", index + 2)
            if end < 0:
                raise ValueError("Unterminated comment.")
            end += 2
            tokens.append(Token("comment", text[index:end]))
        elif char == "`" and mysql:
            end = _quoted(text, index, "`", False)
            tokens.append(Token("identifier", text[index:end], text[index + 1:end - 1].replace("``", "`")))
        elif char == "[" and not mysql:
            end = _quoted(text, index, "]", False)
            tokens.append(Token("identifier", text[index:end], text[index + 1:end - 1].replace("]]", "]")))
        elif char == '"' and not mysql:
            end = _quoted(text, index, '"', False)
            tokens.append(Token("identifier", text[index:end], text[index + 1:end - 1].replace('""', '"')))
        elif char in "'\"":
            end = _quoted(text, index, char, mysql)
            tokens.append(Token("string", text[index:end], _unquote_string(text[index + 1:end - 1], char, mysql)))
        elif (not mysql and char in "Nn" and rest[1:2] == "'") or (mysql and (match := re.match(r"_[A-Za-z0-9]+(?=')", rest))):
            prefix_length = 1 if not mysql else match.end()  # type: ignore[union-attr]
            end = _quoted(text, index + prefix_length, "'", mysql)
            tokens.append(Token("string", text[index:end], _unquote_string(text[index + prefix_length + 1:end - 1], "'", mysql),
                                text[index:index + prefix_length]))
        elif number := _NUMBER.match(rest):
            end = index + number.end()
            tokens.append(Token("number", number.group()))
        elif word := _WORD.match(rest):
            end = index + word.end()
            tokens.append(Token("word", word.group(), word.group()))
        else:
            end = index + 1
            tokens.append(Token("other", char))
        index = end
    return tokens


def quote_identifier(name: str, dialect: Dialect) -> str:
    return "`" + name.replace("`", "``") + "`" if dialect == "mysql" else "[" + name.replace("]", "]]") + "]"


def string_literal(value: str, dialect: Dialect) -> str:
    if dialect == "mysql":
        return "'" + value.replace("\\", "\\\\").replace("'", "''") + "'"
    return "N'" + value.replace("'", "''") + "'"


#: Functions with the same meaning and arguments, written differently: MySQL name → T-SQL name.
_FUNCTIONS_TO_TSQL = {"NOW": "SYSDATETIME", "CURRENT_TIMESTAMP": "SYSDATETIME", "UTC_TIMESTAMP": "SYSUTCDATETIME", "UUID": "NEWID",
                      "IFNULL": "ISNULL", "CHAR_LENGTH": "LEN", "CHARACTER_LENGTH": "LEN"}
_FUNCTIONS_TO_MYSQL = {"GETDATE": "NOW", "SYSDATETIME": "NOW", "GETUTCDATE": "UTC_TIMESTAMP", "SYSUTCDATETIME": "UTC_TIMESTAMP",
                       "NEWID": "UUID", "ISNULL": "IFNULL", "LEN": "CHAR_LENGTH"}


@dataclass(frozen=True)
class Translated:
    text: str
    #: Whether anything beyond identifier quotes and string literal syntax changed.
    rewritten: bool


def translate_expression(text: str, source: Dialect, target: Dialect) -> Translated:
    """An expression (default, CHECK, computed column) moved to ``target``'s quoting and a few equivalent functions.

    Raises ``ValueError`` when the text cannot be tokenized.
    """
    if source == target:
        return Translated(text, False)
    tokens = tokenize(text, source)
    functions = _FUNCTIONS_TO_TSQL if target == "tsql" else _FUNCTIONS_TO_MYSQL
    out: list[str] = []
    rewritten = False
    for position, token in enumerate(tokens):
        if token.kind == "identifier":
            out.append(quote_identifier(token.value, target))
        elif token.kind == "string":
            out.append(string_literal(token.value, target))
        elif token.kind == "word" and token.value.upper() in functions:
            following = next((item for item in tokens[position + 1:] if item.kind not in ("space", "comment")), None)
            bare = token.value.upper() == "CURRENT_TIMESTAMP" and (following is None or following.text != "(")
            if following is not None and following.text == "(" or bare:
                replacement = functions[token.value.upper()]
                out.append(replacement + ("()" if bare else ""))
                rewritten = True
            else:
                out.append(token.text)
        elif token.kind == "comment" and source == "mysql" and token.text.startswith("#"):
            out.append("--" + token.text[1:])
        else:
            out.append(token.text)
    return Translated("".join(out), rewritten)


def strip_parentheses(text: str) -> str:
    """``((0))`` → ``0``: outer parentheses that wrap the whole expression, as SQL Server stores defaults and checks."""
    text = text.strip()
    while text.startswith("(") and text.endswith(")"):
        depth = 0
        for index, char in enumerate(text):
            depth += char == "("
            depth -= char == ")"
            if depth == 0 and index < len(text) - 1:
                return text
        text = text[1:-1].strip()
    return text


# -- module headers --------------------------------------------------------------------------------------------------

_MYSQL_IDENT = r"(?:`(?:[^`]|``)*`|[\w$\u0080-￿]+)"
_MYSQL_USER_PART = r"(?:`(?:[^`]|``)*`|'(?:[^']|'')*'|[\w%.$-]+)"
_MYSQL_HEADER = re.compile(
    r"CREATE\s+(?P<algorithm>(?:ALGORITHM\s*=\s*\w+\s+)?)"
    rf"(?:DEFINER\s*=\s*(?:CURRENT_USER(?:\s*\(\s*\))?|{_MYSQL_USER_PART}\s*@\s*{_MYSQL_USER_PART})\s+)?"
    r"(?P<security>(?:SQL\s+SECURITY\s+\w+\s+)?)(?P<kind>VIEW|PROCEDURE|FUNCTION|TRIGGER)\s+"
    rf"(?P<name>{_MYSQL_IDENT}(?:\s*\.\s*{_MYSQL_IDENT})?)", re.I)
_TSQL_IDENT = r"(?:\[(?:[^\]]|\]\])*\]|\"(?:[^\"]|\"\")*\"|[A-Za-z_@#\u0080-￿][\w@#$\u0080-￿]*)"
_TSQL_HEADER = re.compile(rf"CREATE\s+(?:OR\s+ALTER\s+)?(?P<kind>VIEW|PROC(?:EDURE)?|FUNCTION|TRIGGER)\s+"
                          rf"(?P<name>{_TSQL_IDENT}(?:\s*\.\s*{_TSQL_IDENT}){{0,2}})", re.I)


def _leading_trivia(text: str, dialect: Dialect) -> int:
    """Length of the whitespace and comments before the first statement token."""
    length = 0
    for token in tokenize(text, dialect):
        if token.kind not in ("space", "comment"):
            break
        length += len(token.text)
    return length


@dataclass(frozen=True)
class Header:
    sql: str
    #: Notes about what was changed in the header (definer removed, name qualified).
    notes: tuple[str, ...]


def rewrite_header(definition: str, dialect: Dialect, schema: str, name: str) -> Header | None:
    """The CREATE statement of a view or routine, created as ``schema.name``. ``None`` when the header is not recognised."""
    start = _leading_trivia(definition, dialect)
    pattern = _MYSQL_HEADER if dialect == "mysql" else _TSQL_HEADER
    match = pattern.match(definition, start)
    if not match:
        return None
    qualified = f"{quote_identifier(schema, dialect)}.{quote_identifier(name, dialect)}"
    notes: list[str] = []
    if dialect == "mysql":
        if "DEFINER" in match.group(0).upper():
            notes.append("The DEFINER clause was removed; the object is created with the executing login as its definer.")
        head = f"CREATE {match.group('algorithm')}{match.group('security')}{match.group('kind').upper()} {qualified}"
    else:
        kind = match.group("kind").upper()
        head = f"CREATE {'PROCEDURE' if kind == 'PROC' else kind} {qualified}"
    return Header(definition[:start] + head + definition[match.end():], tuple(notes))


def rewrite_schema_references(text: str, dialect: Dialect, renames: dict[str, str]) -> tuple[str, int]:
    """Replace ``schema.`` qualifiers of renamed schemas (folded names → new names); returns the text and the count."""
    if not renames:
        return text, 0
    tokens = tokenize(text, dialect)
    out: list[str] = []
    count = 0
    for position, token in enumerate(tokens):
        nxt = tokens[position + 1] if position + 1 < len(tokens) else None
        previous = next((item for item in reversed(tokens[:position]) if item.kind != "space"), None)
        qualifier = token.kind in ("identifier", "word") and nxt is not None and nxt.text == "." and (previous is None or previous.text != ".")
        target = renames.get(token.value.casefold()) if qualifier else None
        if target is not None:
            out.append(quote_identifier(target, dialect))
            count += 1
        else:
            out.append(token.text)
    return "".join(out), count


# -- scripts ---------------------------------------------------------------------------------------------------------

_GO = re.compile(r"^[ \t]*GO[ \t]*(?:--[^\n]*)?$", re.I | re.M)
_DELIMITER = re.compile(r"^[ \t]*DELIMITER[ \t]+(\S+)[ \t]*$", re.I | re.M)
_COMPOUND = re.compile(r"CREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*\S+\s+)?(?:PROCEDURE|FUNCTION|TRIGGER|EVENT)\b", re.I)


def _meaningful(text: str, dialect: Dialect) -> bool:
    return any(token.kind not in ("space", "comment") for token in tokenize(text, dialect))


def split_script(text: str, dialect: Dialect) -> list[str]:
    """The statements of a script written by hand, the way the dialect's own tools read it. Never splits inside strings,
    comments or routine bodies.

    SQL Server: batches separated by ``GO`` lines (each batch runs as one request). MySQL: ``DELIMITER`` directives are
    honoured like the mysql client; without them, a script that starts with CREATE PROCEDURE / FUNCTION / TRIGGER / EVENT
    is one statement, anything else is split on ``;`` outside strings and comments. Raises ``ValueError`` on unterminated
    quotes or comments.
    """
    if dialect == "tsql":
        batches = [batch.strip() for batch in _GO.split(text)]
        return [batch for batch in batches if batch and _meaningful(batch, dialect)]
    statements: list[str] = []
    delimiter = ";"
    position = 0
    chunks: list[tuple[str, str]] = []
    for match in _DELIMITER.finditer(text):
        chunks.append((text[position:match.start()], delimiter))
        delimiter = match.group(1)
        position = match.end()
    chunks.append((text[position:], delimiter))
    for chunk, separator in chunks:
        if not _meaningful(chunk, dialect):
            continue
        if separator == ";" and _COMPOUND.match(chunk, _leading_trivia(chunk, dialect)):
            statements.append(chunk.strip().rstrip(";").strip())
            continue
        current: list[str] = []
        for token in tokenize(chunk, dialect):
            current.append(token.text)
            joined = "".join(current)
            if token.kind not in ("string", "identifier", "comment") and joined.endswith(separator):
                statement = joined[:-len(separator)].strip()
                if _meaningful(statement, dialect):
                    statements.append(statement)
                current = []
        rest = "".join(current).strip()
        if rest and _meaningful(rest, dialect):
            statements.append(rest)
    return statements
