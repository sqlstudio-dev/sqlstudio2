# Copyright (c) 2026 dev4fun. All rights reserved.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License, version 2.0,
# as published by the Free Software Foundation.
#
# This program is designed to work with certain software (including
# but not limited to OpenSSL) that is licensed under separate terms, as
# designated in a particular file or component or in included license
# documentation.  The authors of MySQL hereby grant you an additional
# permission to link the program and your derivative works with the
# separately licensed software that they have either included with
# the program or referenced in the documentation.
# This program is distributed in the hope that it will be useful,  but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

"""Schema difference between an existing table's definition and the edited one, by stable ids.

The diff is dialect-neutral: it says what changed. Each designer turns the changes into its own statements
(``TableDesigner.alter_table``) and adds dialect-specific warnings.
"""

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from app.plugins.table_designer import ChangeWarning, ColumnDraft, TableDraft


def _without_origin(item):
    """Compares drafts on what the user can change: ids and server-read origin facts are not part of the definition."""
    return replace(item, origin={}) if hasattr(item, "origin") else item


@dataclass(frozen=True)
class ColumnChange:
    old: "ColumnDraft"
    new: "ColumnDraft"

    @property
    def renamed(self) -> bool:
        return self.old.name != self.new.name

    @property
    def type_changed(self) -> bool:
        return (self.old.type_id, self.old.params) != (self.new.type_id, self.new.params)

    @property
    def definition_changed(self) -> bool:
        """Anything but the name and the comment: type, nullability, default, attributes, computation."""
        def definition(column: "ColumnDraft"):
            return (column.type_id, column.params, column.not_null or column.primary_key, column.default, column.attributes, column.computed)
        return definition(self.old) != definition(self.new)

    @property
    def comment_changed(self) -> bool:
        return self.old.comment != self.new.comment


@dataclass(frozen=True)
class TableChanges:
    original: "TableDraft"
    modified: "TableDraft"
    renamed: bool
    comment_changed: bool
    #: Option id → (old value, new value); ``None`` means not set.
    options_changed: dict
    added_columns: tuple
    dropped_columns: tuple
    changed_columns: tuple[ColumnChange, ...]
    #: Ids of existing columns whose neighbour changed because columns were reordered.
    moved_columns: tuple[str, ...]
    primary_key_changed: bool
    added_indexes: tuple
    dropped_indexes: tuple
    added_foreign_keys: tuple
    dropped_foreign_keys: tuple
    added_triggers: tuple
    dropped_triggers: tuple
    partitioning_changed: bool

    @property
    def is_empty(self) -> bool:
        return not (self.renamed or self.comment_changed or self.options_changed or self.added_columns or self.dropped_columns
                    or self.changed_columns or self.moved_columns or self.primary_key_changed or self.added_indexes
                    or self.dropped_indexes or self.added_foreign_keys or self.dropped_foreign_keys or self.added_triggers
                    or self.dropped_triggers or self.partitioning_changed)

    def predecessor(self, column_id: str) -> str | None:
        """The column before ``column_id`` in the modified table, or ``None`` when it is first."""
        ids = [column.id for column in self.modified.columns]
        index = ids.index(column_id)
        return ids[index - 1] if index else None


def _compare(old_items, new_items):
    """(added, dropped) for id-keyed objects; a changed object is dropped and added again."""
    old = {item.id: item for item in old_items}
    new = {item.id: item for item in new_items}
    added = tuple(item for item in new_items if item.id not in old or _without_origin(old[item.id]) != _without_origin(item))
    dropped = tuple(item for item in old_items if item.id not in new or _without_origin(new[item.id]) != _without_origin(item))
    return added, dropped


def _moved(before: list[str], after: list[str]) -> list[str]:
    """The fewest columns to move: those outside the longest run of ``after`` that keeps its original order."""
    position = {column_id: index for index, column_id in enumerate(before)}
    order = [position[column_id] for column_id in after]
    best = [1] * len(order)
    previous = [-1] * len(order)
    for index in range(len(order)):
        for earlier in range(index):
            if order[earlier] < order[index] and best[earlier] + 1 > best[index]:
                best[index], previous[index] = best[earlier] + 1, earlier
    index = max(range(len(order)), key=lambda item: best[item])
    kept: set[str] = set()
    while index != -1:
        kept.add(after[index])
        index = previous[index]
    return [column_id for column_id in after if column_id not in kept]


def diff_tables(original: "TableDraft", modified: "TableDraft") -> TableChanges:
    old_columns = {column.id: column for column in original.columns}
    new_ids = {column.id for column in modified.columns}
    added_columns = tuple(column for column in modified.columns if column.id not in old_columns)
    dropped_columns = tuple(column for column in original.columns if column.id not in new_ids)
    changed = tuple(change for column in modified.columns if column.id in old_columns
                    for change in [ColumnChange(old_columns[column.id], column)]
                    if change.renamed or change.definition_changed or change.comment_changed)

    kept_before = [column.id for column in original.columns if column.id in new_ids]
    kept_after = [column.id for column in modified.columns if column.id in old_columns]
    moved = _moved(kept_before, kept_after) if kept_before != kept_after else []

    key = lambda draft: [column.id for column in draft.columns if column.primary_key]  # noqa: E731
    options = {option: (original.options.get(option), modified.options.get(option))
               for option in {*original.options, *modified.options} if original.options.get(option) != modified.options.get(option)}
    added_indexes, dropped_indexes = _compare(original.indexes, modified.indexes)
    added_keys, dropped_keys = _compare(original.foreign_keys, modified.foreign_keys)
    added_triggers, dropped_triggers = _compare(original.triggers, modified.triggers)
    return TableChanges(
        original=original, modified=modified, renamed=original.name != modified.name, comment_changed=original.comment != modified.comment,
        options_changed=options, added_columns=added_columns, dropped_columns=dropped_columns, changed_columns=changed,
        moved_columns=tuple(moved), primary_key_changed=key(original) != key(modified),
        added_indexes=added_indexes, dropped_indexes=dropped_indexes, added_foreign_keys=added_keys, dropped_foreign_keys=dropped_keys,
        added_triggers=added_triggers, dropped_triggers=dropped_triggers, partitioning_changed=original.partitioning != modified.partitioning)


def generic_warnings(changes: TableChanges) -> "list[ChangeWarning]":
    """Consequences every engine shares: lost data, conversions that may fail, constraints that existing rows may break."""
    from app.plugins.table_designer import ChangeWarning
    warnings = [ChangeWarning("danger", f"Dropping column {column.name} deletes its data.") for column in changes.dropped_columns]
    for change in changes.changed_columns:
        if change.type_changed:
            warnings.append(ChangeWarning("danger", f"Changing the type of {change.new.name} may truncate or convert its data, or fail."))
        if (change.new.not_null or change.new.primary_key) and not (change.old.not_null or change.old.primary_key):
            warnings.append(ChangeWarning("caution", f"{change.new.name} becomes NOT NULL; this fails if any row has NULL in it."))
        if change.old.computed != change.new.computed and change.old.computed is not None and change.new.computed is None:
            warnings.append(ChangeWarning("caution", f"{change.new.name} stops being computed and keeps its current values."))
    if changes.primary_key_changed:
        warnings.append(ChangeWarning("caution", "The primary key changes: the table is rebuilt, and duplicates make it fail."))
    for index in changes.added_indexes:
        if index.unique:
            warnings.append(ChangeWarning("caution", f"Creating unique index {index.name} fails if existing rows have duplicates."))
    for key in changes.added_foreign_keys:
        warnings.append(ChangeWarning("caution", f"Adding foreign key {key.name} fails if existing rows have no matching parent row."))
    for trigger in changes.dropped_triggers:
        if trigger.id not in {item.id for item in changes.added_triggers}:
            warnings.append(ChangeWarning("caution", f"Dropping trigger {trigger.name} removes its logic."))
    if changes.partitioning_changed:
        warnings.append(ChangeWarning("caution", "Changing partitioning rebuilds the table and can take long on large tables."))
    if changes.renamed:
        warnings.append(ChangeWarning("caution", f"Renaming {changes.original.name} breaks code and views that use the old name."))
    return warnings
