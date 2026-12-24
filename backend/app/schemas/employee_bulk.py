"""Adding many employees from one list: read, check, then add."""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, Field, field_validator

from app.core.employee_list import MAX_CELL, MAX_ROWS

EmployeeBulkField = Literal[
    "id",
    "name_ar",
    "name_en",
    "site",
    "department",
    "duty_unit",
    "duty_post",
    "position",
    "contact",
    "nationality",
    "doj",
    "uae_id_no",
    "uae_id_expiry",
    "passport_no",
    "passport_expiry",
    "dob",
    "status",
]
#: ``ready`` can be added, ``exists`` is already in Sentinel, ``fix`` has a problem.
EmployeeBulkState = Literal["ready", "exists", "fix"]


class EmployeeBulkText(BaseModel):
    text: str = Field(min_length=1, max_length=1_000_000)


class EmployeeBulkRowWrite(BaseModel):
    """One person as text, exactly as the list or the reviewer wrote it."""

    row: int = Field(ge=1)
    id: str = Field(default="", max_length=MAX_CELL)
    name_ar: str = Field(default="", max_length=MAX_CELL)
    name_en: str = Field(default="", max_length=MAX_CELL)
    #: ``al_wathba_1``, ``al_wathba_2`` or ``loaned`` once checked; unreadable text stays as written.
    site: str = Field(default="", max_length=MAX_CELL)
    department: str = Field(default="", max_length=MAX_CELL)
    duty_unit: str = Field(default="", max_length=MAX_CELL)
    duty_post: str = Field(default="", max_length=MAX_CELL)
    position: str = Field(default="", max_length=MAX_CELL)
    contact: str = Field(default="", max_length=MAX_CELL)
    nationality: str = Field(default="", max_length=MAX_CELL)
    doj: str = Field(default="", max_length=MAX_CELL)
    uae_id_no: str = Field(default="", max_length=MAX_CELL)
    uae_id_expiry: str = Field(default="", max_length=MAX_CELL)
    passport_no: str = Field(default="", max_length=MAX_CELL)
    passport_expiry: str = Field(default="", max_length=MAX_CELL)
    dob: str = Field(default="", max_length=MAX_CELL)
    #: What the list says, kept only while it needs attention: left, or not understood.
    status: str = Field(default="", max_length=MAX_CELL)
    #: Loaned by status while the list also gives a site: the site they come from.
    home_site: str = Field(default="", max_length=MAX_CELL)
    #: Texts the reviewer confirmed are in the right box though they look misplaced.
    #: Holding the text itself means a later edit is checked again.
    kept: list[Annotated[str, Field(max_length=MAX_CELL)]] = Field(
        default_factory=list, max_length=20
    )


class EmployeeBulkRows(BaseModel):
    rows: list[EmployeeBulkRowWrite] = Field(min_length=1, max_length=MAX_ROWS)

    @field_validator("rows")
    @classmethod
    def _one_of_each(cls, rows: list[EmployeeBulkRowWrite]) -> list[EmployeeBulkRowWrite]:
        """People are told apart by row, also when a number is in the list twice."""
        if len({row.row for row in rows}) < len(rows):
            raise ValueError("Each row number may be used once.")
        return rows


class EmployeeBulkIssue(BaseModel):
    """A problem that stops the row from being added."""

    field: EmployeeBulkField
    code: Literal[
        "missing",
        "invalid",
        "repeated",
        "taken",
        "too_long",
        "wrong_language",
        "wrong_date",
        "left",
        "misplaced",
    ]
    #: ``repeated``: the other row with the number. ``taken``: who once held it.
    detail: str | None = None
    #: ``misplaced``: the box this text belongs in.
    belongs: EmployeeBulkField | None = None
    #: ``misplaced``: the one-press correction, when there is a safe one. ``clear``: the
    #: right box already holds the same text.
    move: Literal["move", "swap", "clear"] | None = None
    #: ``misplaced``: the reviewer may confirm the text is right where it is.
    can_keep: bool = False


class EmployeeBulkNote(BaseModel):
    """Worth a look; the row can still be added."""

    code: Literal[
        "same_name",
        "same_document",
        "other_name",
        "names_not_compared",
        "new_department",
        "new_unit",
        "new_post",
        "new_position",
        "unknown_nationality",
        "unknown_status",
        "loaned_from",
    ]
    #: ``same_name``, ``same_document``: the number of the existing employee.
    #: ``unknown_status``: the text. ``other_name``: this number is in
    #: Sentinel, and the names do not match. ``names_not_compared``: it is, and
    #: Sentinel has no name in the language of the list. ``loaned_from``: the site the
    #: list also gives.
    detail: str | None = None


class EmployeeBulkRow(EmployeeBulkRowWrite):
    state: EmployeeBulkState
    issues: list[EmployeeBulkIssue]
    notes: list[EmployeeBulkNote]


class EmployeeBulkCheck(BaseModel):
    rows: list[EmployeeBulkRow]


class EmployeeBulkRead(EmployeeBulkCheck):
    #: False when the columns were read in template order.
    headings_found: bool
    unused_headings: list[str]
    #: An uploaded file: the sheet that was read, and the others that also hold people.
    sheet: str | None
    other_sheets: list[str]


class EmployeeBulkResult(BaseModel):
    added: list[str]
    #: Already in Sentinel by the time the list was added, with what was noted on them.
    skipped: list[EmployeeBulkRow]
