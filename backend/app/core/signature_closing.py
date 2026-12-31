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
from docx.text.paragraph import Paragraph

from app.core._docx_helpers import wrap_paragraph_in_bookmark
from app.core.book_text import normalize_ar

_MARK: Final = "GSSG_ManagerSignature"
_NOISE: Final = re.compile(r"[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]")
_PUNCTUATION: Final = re.compile(r"[.,،؛:;/\\()\-\u2013\u2014]+")
# These run on normalize_ar text, which leaves one form of each letter.
_CC: Final = re.compile(
    r"\s*(?:[•·▪●*]\s*نسخه?\b|[•·▪●*\-\s]*(?:نسخه?|صوره?)\W*(?:مع\s+التحيه\W*)?"
    r"(?:الي\b|[:/]|لكل\s+من\b|للسيد|للساد|$)|\W*(?:cc|copy to)\b)",
    re.IGNORECASE,
)
_ENCLOSURES: Final = re.compile(r"\W*(?:(?:ال)?مرفق|attach|enclos)", re.IGNORECASE)
#: The letter's own closing phrases, which are never somebody's name.
_PHRASE: Final = re.compile(
    r"للتفضل|و?تفضلوا|و?تقبلوا|ولكم|يرجي|نرجو|لاتخاذ|لاجراء|شاكرين|مع\s|والسلام|هذا\s|ولا\s|التوقيع|الاسم\W*$"
    r"|.*\b(?:ال)?(?:شكر|احترام|تقدير|احاطه|تحيه)\b|.*\bللعلم\b"
    r"|.*\b(?:regards|sincerely|faithfully|respectfully|thank)\b",
    re.IGNORECASE,
)
_TITLE: Final = re.compile(
    r"(?:ع\s*[\\/.]\s*)?(?:ال)?(?:مدير|نائب|مساعد|رييس|رئيس|مشرف|مسوول|مسؤول|قايد|قائد|ضابط)"
    r"|(?:[a-z&]+\s+){0,5}(?:manager|director|supervisor|head|officer)"
    r"(?:\s*(?:of\b|[-\u2013\u2014,(]).*)?$",
    re.IGNORECASE,
)
#: Compared without «ال».
_RANKS: Final = frozenset(
    [
        "سيد",
        "سيده",
        "مهندس",
        "مهندسه",
        "دكتور",
        "دكتوره",
        "استاذ",
        "مستشار",
        "لواء",
        "عميد",
        "عقيد",
        "مقدم",
        "رايد",
        "رائد",
        "نقيب",
        "ملازم",
        "وكيل",
        "رقيب",
        "عريف",
        "مساعد",
        "شرطي",
        "ركن",
        "اول",
        "ثاني",
        "م",
        "د",
        "mr",
        "mrs",
        "ms",
        "dr",
        "eng",
        "col",
        "lt",
        "capt",
        "major",
    ]
)
#: What may stand before a name with a slash or colon, besides a rank.
_LABELS: Final = frozenset(["اسم", "عن", "توقيع", "name", "signed", "by", "for"])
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
    #: The table cell a paragraph stands in, or the body: names and titles never cross it.
    group: Any
    #: The table with the cell's row and column; None in the body.
    cell: tuple[Any, int, int] | None
    marked: bool


@dataclass(frozen=True, slots=True)
class _People:
    signer: Sequence[str]
    others: Sequence[str]
    titles: Sequence[str]

    def who(self, line: str) -> Who:
        # As written first: «رائد» and «مساعد» are ranks, and first names too.
        written = [_name_words(line, ranks=False), _name_words(line)]
        if not written[1]:
            return "unknown"
        for words in written:
            joined = "".join(words)
            if any(joined == "".join(_known_name(name)) for name in self.signer):
                return "signer"
            if any(joined == "".join(_known_name(name)) for name in self.others):
                return "other"
        # A short form that fits the signer and another manager gives way to the full name.
        for near, names, who in (
            (_middle_names_differ, self.others, "other"),
            (_near, self.signer, "signer"),
        ):
            if any(near(words, _known_name(name)) for words in written for name in names):
                return "other" if who == "other" else "signer"
        return "unknown"

    def mentions_other(self, line: str) -> bool:
        words = _name_words(line)
        return any(
            words[i : i + len(name)] == name
            for name in map(_known_name, self.others)
            if len(name) > 1
            for i in range(len(words) - len(name) + 1)
        )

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


def _known_name(name: str) -> list[str]:
    """A name from the system. Only a rank with «ال» is certain not to be his first name."""
    words = _name_words(name, ranks=False)
    while len(words) > 2 and words[0].startswith("ال") and words[0].removeprefix("ال") in _RANKS:
        words.pop(0)
    return words


def _name_words(text: str, *, ranks: bool = True) -> list[str]:
    """The words of a name, without a label or rank before it: «العقيد الركن/ فلان»."""
    label, separator, rest = text.rpartition("/")
    if not separator:
        label, separator, rest = text.rpartition(":")
    prefix = [word.removeprefix("ال") for word in _words(label)]
    if prefix and all(w in _RANKS or w in _LABELS for w in prefix) and len(_words(rest)) > 1:
        text = rest
    words: list[str] = []
    for word in _words(text):
        if word in {"بن", "بنت", "ابن"}:
            continue
        if words and words[-1] == "عبد":
            words[-1] += word  # عبد الله and عبدالله are one name
        else:
            words.append(word)
    while ranks and len(words) > 2 and words[0].removeprefix("ال") in _RANKS:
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
    return any(_near(_known_name(name), _known_name(other)) for other in names)


def _own_nodes(paragraph: Any, tag: str) -> list[Any]:
    """*tag* elements of this paragraph, tracked insertions and content controls included,
    but not those of a text box anchored in it."""
    return [
        node
        for node in paragraph.iter(qn(tag))
        if next(node.iterancestors(qn("w:p")), None) is paragraph
    ]


def _text(paragraph: Any) -> str:
    parts: list[str] = []
    for node in paragraph.iter(qn("w:t"), qn("w:br"), qn("w:cr"), qn("w:tab")):
        if next(node.iterancestors(qn("w:p")), None) is paragraph:
            parts.append(
                node.text or ""
                if node.tag == qn("w:t")
                else " "
                if node.tag == qn("w:tab")
                else "\n"
            )
    return "".join(parts).strip()


def _read_lines(doc: Any) -> list[_Line]:
    """Every paragraph in reading order, wherever it stands: also in nested tables, content
    controls and text boxes, which python-docx does not list."""
    lines: list[_Line] = []
    body = doc.element.body
    for p in body.iter(qn("w:p")):
        if any(a.tag.endswith("}Fallback") for a in p.iterancestors()):
            continue  # the same text box again, for old versions of Word
        tc = next(p.iterancestors(qn("w:tc")), None)
        cell = None
        if tc is not None:
            row = next(tc.iterancestors(qn("w:tr")))
            table = next(row.iterancestors(qn("w:tbl")))
            column = 0
            for before in row.iter(qn("w:tc")):
                if before is tc:
                    break
                if next(before.iterancestors(qn("w:tr"))) is row:
                    span = before.find(f"{qn('w:tcPr')}/{qn('w:gridSpan')}")
                    column += int(span.get(qn("w:val"))) if span is not None else 1
            cell = (table, list(table.iter(qn("w:tr"))).index(row), column)
        box = next((a for a in p.iterancestors() if a.tag == qn("w:txbxContent")), None)
        marked = any(s.get(qn("w:name")) == _MARK for s in _own_nodes(p, "w:bookmarkStart"))
        group = tc if tc is not None else box if box is not None else body
        lines.append(_Line(Paragraph(p, doc._body), _text(p), group, cell, marked))
    return lines


def _title_under(lines: list[_Line], at: int, people: _People) -> tuple[int | None, bool]:
    """The title belonging to the name at *at*, and whether the block reads one way only."""
    below, understood = _title_below(lines, at, people)
    if below is None and understood:
        return _title_above(lines, at, people)
    return below, understood


def _title_above(lines: list[_Line], at: int, people: _People) -> tuple[int | None, bool]:
    """A title typed over the name. Only a title we know is one: the line above a name is
    otherwise the end of the letter, or something nobody should sign under unseen."""
    column = [i for i in range(at) if lines[i].group is lines[at].group]
    mark = next((i for i in column if lines[i].marked), None)
    if mark is not None:
        column = [i for i in column if i >= mark]
    above = next((i for i in reversed(column[-3:]) if lines[i].text), None)
    if above is None:
        return None, True
    text = lines[above].text
    owner = lines[above - 1] if above and lines[above - 1].group is lines[at].group else None
    if owner is not None and _who_wrote(owner, people) != "unknown":
        return None, True  # it belongs to the name over it
    if owner is not None and people.is_title(text) and _looks_like_a_name(owner.text, people):
        return None, False  # it may belong to either
    if people.is_known_title(text):
        return above, True
    if _PHRASE.match(normalize_ar(text)) or _who_wrote(lines[above], people) != "unknown":
        return None, True
    in_slot = mark is not None and above > mark
    touching = above == at - 1 and len(_words(text)) <= _MAX_NAME_WORDS
    return None, not (in_slot or (touching and not re.search(r"[.:؛]\s*$", text)))


def _title_below(lines: list[_Line], at: int, people: _People) -> tuple[int | None, bool]:
    name = lines[at]
    column = [i for i in range(at + 1, len(lines)) if lines[i].group is name.group]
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
        and lines[below + 1].group is lines[below].group
        and lines[below + 1].text
        and not _CC.match(normalize_ar(lines[below + 1].text))
    )
    return below, people.is_known_title(lines[below].text) or not wraps


def _signable(paragraph: Any) -> bool:
    """Whether the signature can be placed here: in the body or a cell of a body table."""
    parents = [a.tag for a in paragraph._p.iterancestors()]
    known = {qn(tag) for tag in ("w:tc", "w:tr", "w:tbl", "w:body", "w:document")}
    return set(parents) <= known and parents.count(qn("w:tbl")) <= 1


def _replaceable(lines: list[_Line], at: int, people: _People) -> Closing:
    name = lines[at]
    title, understood = _title_under(lines, at, people)
    if not understood or len(_parts(name.text, people)) > 1 or not _signable(name.paragraph):
        return Closing("unclear", name.text.splitlines()[0])
    top = at if title is None else min(at, title)
    above = lines[top - 1] if top and lines[top - 1].group is name.group else lines[top]
    return Closing(
        "replace",
        name.text,
        name.paragraph,
        lines[title].paragraph if title is not None else None,
        # Table names are signed on their own line; the image rises from it.
        name.paragraph if name.cell is not None else above.paragraph,
    )


def _parts(text: str, people: _People) -> list[str]:
    """One paragraph may hold name and title: on two lines (Shift+Enter), with a dash
    between them, or as «title/ name»."""
    parts = [part for part in re.split(r"\n|\s[-\u2013\u2014]\s", text) if part.strip()]
    label, slash, name = text.partition("/")
    if len(parts) == 1 and slash and name.strip() and people.is_title(label):
        return [label, name]
    return parts


def _who_wrote(line: _Line, people: _People) -> Who:
    found = {people.who(part) for part in _parts(line.text, people)}
    # «فلان (بالإنابة)», «فلان/ مدير الفرع»
    before, *more = re.split(r"[(/\-\u2013\u2014]", line.text, maxsplit=1)
    if more and people.who(before) == "signer" and not people.mentions_other(line.text):
        found.add("signer")
    # «اعتماد/ فلان»: any short label, since the paper then stays as written.
    label, separator, after = line.text.rpartition("/")
    if not separator:
        label, separator, after = line.text.rpartition(":")
    if (
        separator
        and len(_words(label)) <= 3
        and people.who(after) == "signer"
        and not people.mentions_other(line.text)
    ):
        found.add("signer")
    return "signer" if "signer" in found else "other" if "other" in found else "unknown"


def _looks_like_a_name(text: str, people: _People) -> bool:
    return (
        len(_name_words(text)) in range(2, _MAX_NAME_WORDS + 1)
        and not re.search(r"\d|[،,]", text)
        and not people.is_title(text)
        and not any(rule.match(normalize_ar(text)) for rule in (_PHRASE, _ENCLOSURES, _CC))
    )


def _text_after(lines: list[_Line], at: int, title: int | None) -> bool:
    """Whether the letter goes on after this block, beyond its list of enclosures."""
    rest = lines[(at if title is None else max(at, title)) + 1 :]
    return any(line.text and not _ENCLOSURES.match(normalize_ar(line.text)) for line in rest)


def _in_a_list(lines: list[_Line], at: int) -> bool:
    """A name without a title, among other entries of a table, is on a list."""
    cell = lines[at].cell
    return cell is not None and any(
        line.text and line.cell is not None and line.cell[0] is cell[0] and line.cell != cell
        for line in lines
    )


def _headed_as_names(lines: list[_Line], at: int) -> bool:
    cell = lines[at].cell
    return cell is not None and any(
        x.cell is not None
        and x.cell[0] is cell[0]
        and x.cell[2] == cell[2]
        and x.cell[1] < cell[1]
        and re.match(r"(?:ال)?(?:اسم|اسماء)\b|names?\b", normalize_ar(x.text), re.IGNORECASE)
        for x in lines
    )


def _ends_paper(lines: list[_Line], at: int) -> bool:
    """Whether the paper ends with this table row, in a column that is not headed as names."""
    cell = lines[at].cell
    assert cell is not None
    if any(x.text and (x.cell is None or x.cell[:2] != cell[:2]) for x in lines[at + 1 :]):
        return False
    return not _headed_as_names(lines, at)


def _read_slot(lines: list[_Line], mark: int, people: _People) -> Closing | None:
    """The closing under the template's signature mark. None when the mark was moved or
    the author left the slot empty."""
    filled = [i for i in range(mark, len(lines)) if lines[i].group is lines[mark].group]
    filled = [i for i in filled if lines[i].text]
    if filled and filled[0] == mark and _who_wrote(lines[mark], people) == "unknown":
        if people.mentions_other(lines[mark].text):
            return Closing("unclear", lines[mark].text)
        filled = filled[1:]  # the author's text ran into the marked line
    if not filled:
        return None
    at = filled[0]
    line = lines[at]
    who = _who_wrote(line, people)
    if who == "signer":
        return Closing("keep")
    if who == "other":
        # Text under the block makes it the addressee, or one of two closings.
        if _text_after(lines, at, _title_under(lines, at, people)[0]):
            return Closing("unclear", line.text.splitlines()[0])
        return _replaceable(lines, at, people)
    # A name-like line with a title or one short line under it closes the paper, unless a
    # name we know does so further down: then it was the letter going on.
    if _looks_like_a_name(line.text, people) and not any(
        _who_wrote(lines[i], people) != "unknown" for i in filled[1:]
    ):
        under = next((lines[i].text for i in filled[1:] if i <= at + 3), "")
        # A date, a phone number or a list of enclosures is not a title.
        short = (
            0 < len(_words(under)) <= _MAX_NAME_WORDS
            and not re.search(r"\d{3}|\d\s*/\s*\d", under)
            and not any(rule.match(normalize_ar(under)) for rule in (_PHRASE, _ENCLOSURES))
        )
        if short or _title_below(lines, at, people)[0] is not None:
            return Closing("unclear", line.text)
        if not _text_after(lines, at, None):
            return Closing("unclear", line.text)
    if len(_words(line.text)) <= _MAX_TITLE_WORDS and people.mentions_other(line.text):
        return Closing("unclear", line.text)
    return None


def _read(doc: Any, people: _People) -> Closing:
    lines = _read_lines(doc)
    mark = next((i for i, line in enumerate(lines) if line.marked), None)
    start = mark if mark is not None else -1
    label = next(
        (i for i, x in enumerate(lines) if i > start and _CC.match(normalize_ar(x.text))),
        len(lines),
    )
    lines = lines[:label]
    if mark is not None and (slot := _read_slot(lines, mark, people)) is not None:
        return slot

    # (index, who, title) of every name that could close the paper.
    names: list[tuple[int, Who, int | None]] = []
    in_last_row: str | None = None
    for at, line in enumerate(lines):
        if not line.text:
            continue
        who = _who_wrote(line, people)
        title, understood = _title_under(lines, at, people)
        if who != "unknown":
            listed = line.cell is not None and (
                _headed_as_names(lines, at)
                or (
                    title is None
                    and (_in_a_list(lines, at) or (mark is not None and lines[mark].cell is None))
                )
            )
            if not listed:
                names.append((at, who, title))
            elif who == "other" and mark is None and _ends_paper(lines, at):
                in_last_row = line.text
        elif (
            len(_words(line.text)) <= _MAX_TITLE_WORDS
            and people.mentions_other(line.text)
            and not _in_a_list(lines, at)
            and not _text_after(lines, at, None)
        ):
            names.append((at, who, title))
        elif title is not None and _looks_like_a_name(line.text, people):
            end = title if understood else title + 1  # a title on two lines
            if not _text_after(lines, at, end):
                names.append((at, who, title))
    if in_last_row is not None and not any(who == "signer" for _, who, _ in names):
        return Closing("unclear", in_last_row.splitlines()[0])  # a list entry, or the closing?
    if not names:
        return Closing("keep")  # nobody's name closes the paper: there is none to correct

    at, who, title = names[-1]
    last, earlier = lines[at], names[:-1]
    if who == "signer":
        # The signer listed in a table under somebody else's closing does not sign there.
        body = next((lines[i] for i, w, _ in reversed(earlier) if lines[i].cell is None), None)
        if last.cell is not None and body is not None and _who_wrote(body, people) == "other":
            return Closing("unclear", body.text.splitlines()[0])
        return Closing("keep")
    if who == "unknown":
        return Closing("unclear", last.text.splitlines()[0])
    if last.cell is not None and any(
        w == "signer" and (cell := lines[i].cell) is not None and cell[:2] == last.cell[:2]
        for i, w, _ in earlier
    ):
        return Closing("keep")  # two signatories side by side, and the signer is one of them
    if _text_after(lines, at, title):
        # Above an empty signature slot it is the addressee. Without the slot, who can tell?
        addressee = mark is not None and mark > at
        return Closing("keep") if addressee else Closing("unclear", last.text.splitlines()[0])
    if any(t is not None or len(_parts(lines[i].text, people)) > 1 for i, _, t in earlier):
        return Closing("unclear", last.text.splitlines()[0])
    return _replaceable(lines, at, people)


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
    nodes = _own_nodes(paragraph._p, "w:t")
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
