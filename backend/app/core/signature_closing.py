"""Whose name closes a paper written in Word, and how to put the signer's there.

A Word-written paper is signed on a copy of the author's own file, so the typed closing
stays unless it is changed. ``read_closing`` decides from the text alone; ``rewrite_closing``
applies that decision to the signed copy. Only the block that ends the letter counts: the
line under the template's signature mark, else the last name in the paper. The same name as
the addressee, in the text, in a staff table or under «نسخة إلى» is never touched, and
anything that could be read two ways is refused rather than guessed.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Final, Literal

from docx import Document
from docx.oxml.ns import qn
from docx.table import Table
from docx.text.paragraph import Paragraph

from app.core._docx_helpers import wrap_paragraph_in_bookmark
from app.core.book_text import normalize_ar

_MARK: Final = "GSSG_ManagerSignature"
_NOISE: Final = re.compile(r"[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]")
_PUNCTUATION: Final = re.compile(r"[.,،؛:;/\\()\-\u2013\u2014]+")
# Compared after normalize_ar, which leaves one form of each of these letters.
_CC: Final = re.compile(r"(?:نسخه|صوره)\s*(?:مع\s+التحيه\s*)?(?:الي\b|:|ل)|cc\b", re.IGNORECASE)
_TITLE: Final = re.compile(
    r"(?:ع\s*[\\/.]\s*)?(?:ال)?(?:مدير|نائب|مساعد|رييس|رئيس|مشرف|مسوول|مسؤول|قايد|قائد|ضابط)"
    r"|(?:(?:acting|deputy|assistant|branch|project|general)\s+)*"
    r"(?:manager|director|supervisor|head)\b",
    re.IGNORECASE,
)
_RANKS: Final = frozenset(
    [
        "السيد",
        "السيده",
        "المهندس",
        "المهندسه",
        "الدكتور",
        "الدكتوره",
        "الاستاذ",
        "اللواء",
        "العميد",
        "العقيد",
        "المقدم",
        "الرايد",
        "الرائد",
        "النقيب",
        "الملازم",
        "اول",
        "الوكيل",
        "الرقيب",
        "المساعد",
        "م",
        "د",
        "mr",
        "mrs",
        "ms",
        "dr",
        "eng",
        "col",
        "capt",
        "major",
    ]
)
#: One wrong letter in the signer's own name is still the signer.
_SAME_NAME: Final = 0.95
_MAX_NAME_WORDS: Final = 7
_MAX_TITLE_WORDS: Final = 12

Who = Literal["signer", "other", "unknown"]


@dataclass(frozen=True, slots=True)
class Closing:
    """``keep``: sign as written. ``replace``: ``name`` belongs to another manager.
    ``unclear``: somebody closes the paper, but not a person that can be replaced safely."""

    action: Literal["keep", "replace", "unclear"]
    name: str = ""
    name_paragraph: Any | None = None
    title_paragraph: Any | None = None
    anchor: Any | None = None


@dataclass(frozen=True, slots=True)
class _Line:
    paragraph: Any
    text: str
    #: Paragraphs a reader sees as one column: a stretch of the body, or one table cell.
    group: int
    #: The table the cell belongs to, with its row and column; None in the body.
    cell: tuple[int, int, int] | None
    marked: bool


@dataclass(frozen=True, slots=True)
class _People:
    signer: Sequence[str]
    others: Sequence[str]
    titles: Sequence[str]

    def who(self, line: str) -> Who:
        words = _name_words(line)
        if not words:
            return "unknown"
        # An exact name decides before any tolerance: two managers may share most of theirs.
        for names, who in ((self.signer, "signer"), (self.others, "other")):
            if any("".join(words) == "".join(_name_words(name)) for name in names):
                return who  # type: ignore[return-value]
        if any(_near(words, _name_words(name)) for name in self.signer):
            return "signer"
        if any(_middle_names_differ(words, _name_words(name)) for name in self.others):
            return "other"
        return "unknown"

    def is_title(self, text: str) -> bool:
        words = _words(text)
        return bool(words) and (
            self.is_known_title(text)
            or (
                len(words) <= _MAX_TITLE_WORDS
                and _TITLE.match(normalize_ar(_NOISE.sub("", text))) is not None
            )
        )

    def is_known_title(self, text: str) -> bool:
        return any(_words(text) == _words(title) for title in self.titles if title)


def _words(text: str) -> list[str]:
    return normalize_ar(_PUNCTUATION.sub(" ", _NOISE.sub("", text))).casefold().split()


def _name_words(text: str) -> list[str]:
    words = _words(text)
    while len(words) > 2 and words[0] in _RANKS:
        words.pop(0)
    return words


def _middle_names_differ(a: list[str], b: list[str]) -> bool:
    """Same first and last names; one side only leaves some of the middle names out."""
    short, long = sorted((a, b), key=len)
    if len(short) < 2 or len(long) > _MAX_NAME_WORDS:
        return False
    if short[0] != long[0] or short[-1] != long[-1]:
        return False
    rest = iter(long)
    return all(word in rest for word in short)


def _near(a: list[str], b: list[str]) -> bool:
    if _middle_names_differ(a, b):
        return True
    # The first name must be right: a brother's name differs by one letter there too.
    return (
        bool(a and b)
        and a[0] == b[0]
        and SequenceMatcher(None, "".join(a), "".join(b)).ratio() >= _SAME_NAME
    )


def is_same_person(name: str, names: Sequence[str]) -> bool:
    """Whether *name* is one of *names*, spelled differently or with fewer middle names."""
    return any(_near(_name_words(name), _name_words(other)) for other in names)


def _read_lines(doc: Any) -> list[_Line]:
    """Every paragraph in reading order, tables where they stand, merged cells once."""
    lines: list[_Line] = []
    group = tables = 0

    def add(paragraph: Any, cell: tuple[int, int, int] | None) -> None:
        marked = any(
            start.get(qn("w:name")) == _MARK for start in paragraph._p.iter(qn("w:bookmarkStart"))
        )
        lines.append(_Line(paragraph, paragraph.text.strip(), group, cell, marked))

    for block in doc.iter_inner_content():
        if isinstance(block, Paragraph):
            add(block, None)
        elif isinstance(block, Table):
            tables += 1
            seen: set[Any] = set()
            for row_index, row in enumerate(block.rows):
                for column, cell in enumerate(row.cells):
                    if cell._tc in seen:
                        continue
                    seen.add(cell._tc)
                    group += 1
                    for paragraph in cell.paragraphs:
                        add(paragraph, (tables, row_index, column))
            group += 1
    return lines


def _title_under(lines: list[_Line], at: int, people: _People) -> tuple[int | None, bool]:
    """The title belonging to the name at *at*, and whether the block reads one way only."""
    name = lines[at]
    column = [i for i in range(at + 1, len(lines)) if lines[i].group == name.group]
    below = next((i for i in column[:3] if lines[i].text), None)
    if below is None and name.cell is not None and not any(lines[i].text for i in column):
        table, row, col = name.cell
        below = next((i for i, x in enumerate(lines) if x.cell == (table, row + 1, col)), None)
        if below is not None and not people.is_title(lines[below].text):
            below = None
    if below is None or _CC.match(normalize_ar(lines[below].text)):
        return None, True
    if "\n" in lines[below].text or not people.is_title(lines[below].text):
        # Text directly under a name may be the rest of its block; further down it is not.
        return None, below > at + 1
    wraps = (
        below + 1 < len(lines)
        and lines[below + 1].group == lines[below].group
        and lines[below + 1].text
        and not _CC.match(normalize_ar(lines[below + 1].text))
    )
    return below, people.is_known_title(lines[below].text) or not wraps


def _replaceable(lines: list[_Line], at: int, people: _People) -> Closing:
    name = lines[at]
    title, understood = _title_under(lines, at, people)
    if not understood or "\n" in name.text:
        return Closing("unclear", name.text.splitlines()[0])
    above = lines[at - 1] if at and lines[at - 1].group == name.group else name
    return Closing(
        "replace",
        name.text,
        name.paragraph,
        lines[title].paragraph if title is not None else None,
        # Table names are signed on their own line; the image rises from it.
        name.paragraph if name.cell is not None else above.paragraph,
    )


def _who_wrote(line: _Line, people: _People) -> Who:
    """A paragraph may hold name and title on separate lines (Shift+Enter)."""
    found = {people.who(part) for part in line.text.splitlines() if part.strip()}
    return "signer" if "signer" in found else "other" if "other" in found else "unknown"


def _looks_like_a_name(text: str) -> bool:
    return len(_name_words(text)) in range(2, _MAX_NAME_WORDS + 1) and not re.search(
        r"[\d:/،,]", text
    )


def _read(doc: Any, people: _People) -> Closing:
    lines = _read_lines(doc)
    mark = next((i for i, line in enumerate(lines) if line.marked), None)
    label = next(
        (
            i
            for i, line in enumerate(lines)
            if i > (mark if mark is not None else -1) and _CC.match(normalize_ar(line.text))
        ),
        len(lines),
    )
    lines = lines[:label]

    unknown_at_mark: Closing | None = None
    if mark is not None:
        slot = [i for i in range(mark, len(lines)) if lines[i].group == lines[mark].group]
        filled = [i for i in slot if lines[i].text]
        if filled and filled[0] == mark and _who_wrote(lines[mark], people) == "unknown":
            filled = filled[1:]  # the author's text ran into the marked line
        if filled:
            at = filled[0]
            who = _who_wrote(lines[at], people)
            if who == "signer":
                return Closing("keep")
            if who == "other":
                return _replaceable(lines, at, people)
            if not people.is_title(lines[at].text) and _looks_like_a_name(lines[at].text):
                title, _ = _title_under(lines, at, people)
                if title is not None or len(filled) == 1:
                    unknown_at_mark = Closing("unclear", lines[at].text)

    # (index, who, has a title) of every name that could close the paper.
    names: list[tuple[int, Who, bool]] = []
    for at, line in enumerate(lines):
        if not line.text:
            continue
        who = _who_wrote(line, people)
        title = _title_under(lines, at, people)[0]
        if who != "unknown":
            names.append((at, who, title is not None or "\n" in line.text))
        elif (
            title is not None
            and line.cell is None
            and not people.is_title(line.text)
            and _looks_like_a_name(line.text)
            and not any(rest.text for rest in lines[title + 1 :])
        ):
            names.append((at, "unknown", True))
    if not names:
        # Nobody's name closes the paper: there is none to correct.
        return unknown_at_mark or Closing("keep")

    at, who, _titled = names[-1]
    last = lines[at]
    if who == "unknown":
        return Closing("unclear", last.text)
    earlier = names[:-1]
    if who == "signer":
        closes_elsewhere = last.cell is not None and next(
            (lines[i] for i, other, titled in earlier if other == "other" and titled), None
        )
        if closes_elsewhere and closes_elsewhere.cell is None:
            return Closing("unclear", closes_elsewhere.text)
        return Closing("keep")
    if last.cell is not None and any(
        other == "signer" and (cell := lines[i].cell) is not None and cell[0] == last.cell[0]
        for i, other, _ in earlier
    ):
        return Closing("keep")  # two signatories side by side, and the signer is one of them
    closing = _replaceable(lines, at, people)
    end = max(
        i for i, line in enumerate(lines) if i == at or line.paragraph is closing.title_paragraph
    )
    if any(titled for _, _, titled in earlier) or any(rest.text for rest in lines[end + 1 :]):
        return Closing("unclear", last.text.splitlines()[0])
    return closing


def read_closing(
    docx_path: Path | str,
    *,
    signer_names: Sequence[str],
    other_names: Sequence[str],
    titles: Sequence[str],
) -> Closing:
    """Decide for *docx_path*. *titles* are the known signing titles."""
    return _read(Document(str(docx_path)), _People(signer_names, other_names, titles))


def _set_text(paragraph: Any, text: str) -> bool:
    """Replace the words of *paragraph*, keeping the formatting of its longest run."""
    nodes = [
        node
        for node in paragraph._p.iter(qn("w:t"))
        if next(node.iterancestors(qn("w:p")), None) is paragraph._p
    ]
    if not nodes:
        return False
    keep = max(nodes, key=lambda node: len(node.text or ""))
    for node in nodes:
        node.text = text if node is keep else ""
    return True


def _move_mark(doc: Any, paragraph: Any) -> None:
    """Leave the one signature mark on *paragraph*, where the image belongs."""
    for start in list(doc.element.body.iter(qn("w:bookmarkStart"))):
        if start.get(qn("w:name")) != _MARK:
            continue
        for end in list(doc.element.body.iter(qn("w:bookmarkEnd"))):
            if end.get(qn("w:id")) == start.get(qn("w:id")):
                end.getparent().remove(end)
        start.getparent().remove(start)
    wrap_paragraph_in_bookmark(paragraph, _MARK)


def rewrite_closing(
    docx_path: Path | str,
    *,
    signer_names: Sequence[str],
    other_names: Sequence[str],
    titles: Sequence[str],
    name: str,
    title: str,
) -> bool:
    """Put *name* and *title* in the closing of *docx_path* and mark the line above it for
    the signature. False when it names nobody else."""
    doc = Document(str(docx_path))
    closing = _read(doc, _People(signer_names, other_names, titles))
    if closing.action != "replace" or not _set_text(closing.name_paragraph, name):
        return False
    if closing.title_paragraph is not None:
        _set_text(closing.title_paragraph, title)
    _move_mark(doc, closing.anchor)
    doc.save(str(docx_path))
    return True
