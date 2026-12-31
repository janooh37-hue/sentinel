"""Whose name closes a paper written in Word, and how to put the signer's there.

A Word-written paper is signed on a copy of the author's own file, so the typed closing
stays unless it is changed. ``read_closing`` decides from the text alone; ``rewrite_closing``
applies that decision to the signed copy.

The rule is proof, not suspicion. The closing block is what follows the last line of letter
text. The paper is signed as written only when that block names the signer and nobody else,
or names nobody. Another manager's name is replaced only when it stands alone in that block,
in the body, in the standard place. Everything else is refused.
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
    r"[•·▪●*\-\s]*(?:نسخه?|صوره?)\W*(?:مع\s+التحيه\W*)?"
    r"(?:الي\b|[:/]|لكل\s+من\b|للسيد|للساد|$)|\W*(?:cc|copy to)\b",
    re.IGNORECASE,
)
#: «• نسخة ملف الفرع»: a copy line, unless a closing still follows it.
_BULLET_COPY: Final = re.compile(r"\s*[•·▪●*]\s*نسخه?\b(?!\s+من\b)")
_ENCLOSURES: Final = re.compile(
    r"\W*(?:(?:ال)?مرفق(?!\s+(?:لكم|لسعاد|لسياد|اليكم|طي))|attach|enclos)", re.IGNORECASE
)
#: The letter's own closing phrases, which are never somebody's name.
_PHRASE: Final = re.compile(
    r"للتفضل|و?تفضلوا|و?تقبلوا|ولكم|يرجي|نرجو|لاتخاذ|لاجراء|شاكرين|مع\s|والسلام|والله|تحيه\s|هذا\s|ولا\s|التوقيع|الاسم\W*$"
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
#: A date, a telephone or reference number, or a label with nothing after it.
_NOTE: Final = re.compile(r".*\d{3}|.*\d\s*/\s*\d|(?:\S+\s+){0,2}\S+\s*:\s*$")
#: Words of a sentence, never of a name. «على» is not one: normalized, it is the name «علي».
_SENTENCE: Final = re.compile(
    r".*\b(?:لكم|من|في|الي|ان|التي|الذي|هذا|هذه|تم|يرجي|نرجو|the|to|is|we|you|your|please)\b",
    re.IGNORECASE,
)
#: Column heads: a list of staff, and a table people sign in.
_NAMES_HEAD: Final = re.compile(
    r".*\b(?:ال)?(?:اسم|اسماء|موظف|موظفين|names?|employee)\b", re.IGNORECASE
)
_SIGN_HEAD: Final = re.compile(r".*(?:توقيع|signature)", re.IGNORECASE)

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
    #: The line the signature image belongs to.
    anchor: Any | None = None


@dataclass(frozen=True, slots=True)
class _Line:
    paragraph: Any
    text: str
    #: The table cell a paragraph stands in, or the body: names and titles never cross it.
    group: Any
    #: The table with the cell's row and column; None outside tables.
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

    def is_replaceable_title(self, text: str) -> bool:
        line = "".join(_words(text))
        return any(
            SequenceMatcher(None, line, "".join(_words(title))).ratio() >= _SAME_TITLE
            for title in self.titles
            if title
        )

    def is_known_title(self, text: str) -> bool:
        return any(_words(text) == _words(title) for title in self.titles if title)


#: An older wording of a stored title is still that title; a sentence is not.
_SAME_TITLE: Final = 0.8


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


def _parts(text: str, people: _People) -> list[str]:
    """One paragraph may hold name and title: on two lines (Shift+Enter), with a dash
    between them, or as «title/ name»."""
    parts = [part for part in re.split(r"\n|\s[-\u2013\u2014]\s", text) if part.strip()]
    label, slash, name = text.partition("/")
    if len(parts) == 1 and slash and name.strip() and people.is_title(label):
        return [label, name]
    return parts


def _who_wrote(text: str, people: _People) -> Who:
    """Whom a line names, also inside «اعتماد/ فلان», «فلان (بالإنابة)» or «فلان، التاريخ»."""
    found = {people.who(part) for part in _parts(text, people)}
    if people.mentions_other(text) and len(_words(text)) <= _MAX_TITLE_WORDS:
        found.add("other")
    before = re.split(r"[(/\-\u2013\u2014]", text, maxsplit=1)[0]
    after = re.split(r"[/:]", text)[-1]
    if "other" not in found and "signer" in {people.who(before), people.who(after)}:
        found.add("signer")
    return "other" if "other" in found else "signer" if "signer" in found else "unknown"


Kind = Literal["signer", "other", "mention", "title", "name", "aside", "copy", "text"]


def _kind(text: str, people: _People) -> Kind:
    """What a line is. ``name``: it could be somebody's name, but nobody we know.
    ``mention``: another manager's name among other words. ``aside``: it may stand next to
    a closing without being letter text."""
    who = _who_wrote(text, people)
    if who != "unknown":
        alone = who == "signer" or any(people.who(x) == "other" for x in _parts(text, people))
        return who if alone else "mention"
    plain = normalize_ar(text)
    if _CC.match(plain) or _BULLET_COPY.match(plain):
        return "copy"
    words = len(_words(text))
    if words <= _MAX_TITLE_WORDS and any(r.match(plain) for r in (_ENCLOSURES, _PHRASE)):
        return "aside"
    if words <= _MAX_NAME_WORDS and _NOTE.match(plain):
        return "aside"
    if people.is_title(text):
        return "title"
    sentence = "/" not in text and _SENTENCE.match(plain)
    if words <= _MAX_NAME_WORDS and not sentence and not re.search(r"\d{3}|[،,.؛]", text):
        return "name"
    return "text"


def _signable(paragraph: Any) -> bool:
    """In the body itself, where the signature can be placed."""
    parent = paragraph._p.getparent()
    return parent is not None and parent.tag == qn("w:body")


def _copy_list(lines: list[_Line], kinds: list[tuple[int, Kind]]) -> int:
    """Where the list of copies under a closing starts, as a position in *kinds*. Such a
    line inside the letter is letter text: only one right after a name starts the list."""
    for at, (i, kind) in enumerate(kinds):
        if kind != "copy":
            continue
        before = next((k for _, k in reversed(kinds[:at]) if k not in {"title", "aside"}), None)
        after = [k for _, k in kinds[at + 1 :]]
        # «• نسخة …» may also be an item of the letter, with the closing still to come.
        item = _CC.match(normalize_ar(lines[i].text)) is None and any(
            k in {"signer", "other", "mention"}
            or (k == "name" and after[n + 1 : n + 2] == ["title"])
            for n, k in enumerate(after)
        )
        if before in {"signer", "other", "mention", "name"} and not item:
            return at
    return len(kinds)


def _read(doc: Any, people: _People) -> Closing:
    lines = _read_lines(doc)
    body = [i for i, line in enumerate(lines) if line.cell is None and line.text]
    kinds = [(i, _kind(lines[i].text, people)) for i in body]
    mark = next((i for i, line in enumerate(lines) if line.marked and line.cell is None), None)
    # A copy line in the heading of a memo stands over the letter, not under its closing.
    first = sum(i < mark for i, _ in kinds) if mark is not None else 0
    copies = first + _copy_list(lines, kinds[first:])
    if mark is not None or all(k != "text" for _, k in kinds[copies + 1 :]):
        kinds = kinds[:copies]
    # A sentence with his name is letter text when somebody closes the paper after it.
    closer = max((i for i, _ in kinds if people.who(lines[i].text) != "unknown"), default=-1)
    for at, (i, kind) in enumerate(kinds):
        if kind == "mention":
            titled = at + 1 < len(kinds) and kinds[at + 1][1] == "title"
            letter = i < closer and not titled and (mark is None or i < mark)
            kinds[at] = (i, "text" if letter else "other")
    end_of_text = max((at for at, (_, k) in enumerate(kinds) if k in {"text", "copy"}), default=-1)
    block = kinds[end_of_text + 1 :]

    marked = mark is not None and any(i > mark for i, _ in block)
    if (
        mark is not None
        and marked
        and (not kinds or end_of_text < 0 or kinds[end_of_text][0] <= mark)
    ):
        block = [(i, k) for i, k in block if i >= mark]  # what the author typed in the slot
    else:
        marked = False

    known = [at for at, (_, k) in enumerate(block) if k in {"signer", "other"}]
    others = [at for at in known if block[at][1] == "other"]
    # Somebody unknown closes with a title, or stands where the signature goes.
    strangers = [
        at
        for at, (_, k) in enumerate(block)
        if k == "name" and at + 1 < len(block) and block[at + 1][1] == "title"
    ]
    if known and not others:
        if strangers:
            return Closing("unclear", lines[block[strangers[0]][0]].text)
        if not any(people.who(lines[block[at][0]].text) == "signer" for at in known):
            # «للتواصل/ فلان»: he may be named here without closing the paper.
            before = [i for i, k in block[: known[0]] if k in {"name", "title"}]
            if before:
                return Closing("unclear", lines[before[0]].text.splitlines()[0])
            return _read_tables(lines, people)
        return Closing("keep")
    if others:
        return _another(lines, block, others[0], people, marked=marked, moved=mark is not None)
    # A bare line may be the heading of a table that follows it.
    last_cell = max((i for i, x in enumerate(lines) if x.cell and x.text), default=-1)
    unknown = strangers or [
        at
        for at, (i, k) in enumerate(block)
        if k == "name" and len(_words(lines[i].text)) > 1 and (marked or i > last_cell)
    ]
    if unknown:
        return Closing("unclear", lines[block[unknown[0]][0]].text.splitlines()[0])
    if mark is not None:
        slot = [(i, k) for i, k in kinds if i >= mark and (i > mark or k in {"name", "title"})]
        typed = next(
            (
                i
                for i, k in slot
                if k not in {"aside", "copy"}
                # «فلان الفلاني 12345»: three words before the number may be a name.
                or (k == "aside" and re.match(r"(?:[^\W\d]+\s+){3,}\d{3}", lines[i].text))
            ),
            None,
        )
        if typed is not None:
            return Closing("unclear", lines[typed].text.splitlines()[0])  # the slot is not empty
    # Higher up he is the addressee, but only an empty slot below says where to sign.
    addressee = next((i for i, k in reversed(kinds) if k == "other"), None)
    if addressee is not None and (mark is None or mark < addressee):
        return Closing("unclear", lines[addressee].text.splitlines()[0])
    return _read_tables(lines, people)


def _another(
    lines: list[_Line],
    block: list[tuple[int, Kind]],
    at: int,
    people: _People,
    *,
    marked: bool,
    moved: bool,
) -> Closing:
    """Another manager is in the closing block: replace him if nothing speaks against it."""
    index = block[at][0]
    name = lines[index]
    refused = Closing("unclear", name.text.splitlines()[0])
    if len(_parts(name.text, people)) > 1 or people.who(name.text) != "other":
        return refused  # more than his name is on the line
    near = [
        n
        for n in (at + 1, at - 1)
        if 0 <= n < len(block) and block[n][1] == "title" and abs(block[n][0] - index) <= 3
    ]
    title = block[near[0]][0] if near else None
    if title is not None and not people.is_replaceable_title(lines[title].text):
        return refused
    if not marked and (moved or title is None):
        return refused  # not in the slot, and no title to prove it is a closing
    top = min(index, title) if title is not None else index
    for i, kind in block:
        if i in {index, title}:
            continue
        if kind == "aside" and (i < top or _ENCLOSURES.match(normalize_ar(lines[i].text))):
            continue
        # A short sentence higher up is not a second person; anything closer may be.
        if kind != "name" or i > top or i == top - 1 or marked:
            return refused
    if not marked and top and lines[top - 1].cell is None and lines[top - 1].text:
        return refused  # joined to the letter: «يرجى تسهيل مهمة السيد» and then his name
    above = next((x for x in reversed(lines[:top]) if x.text and x.cell is None), None)
    if above is not None and above.text.rstrip().endswith((":", "/")):
        return refused  # the letter names him: «يرجى تسهيل مهمة السيد:»
    anchor = lines[top - 1] if top and lines[top - 1].cell is None else lines[top]
    paragraphs = [name.paragraph, anchor.paragraph]
    if title is not None:
        paragraphs.append(lines[title].paragraph)
    if not all(_signable(paragraph) for paragraph in paragraphs):
        return refused
    return Closing(
        "replace",
        name.text,
        name.paragraph,
        lines[title].paragraph if title is not None else None,
        anchor.paragraph,
    )


def _read_tables(lines: list[_Line], people: _People) -> Closing:
    """Nobody closes the paper in the body. Tables are never rewritten: another manager in
    one is refused, unless it is a list of staff or the signer signs beside him."""
    cells = [(line, line.cell) for line in lines if line.cell is not None and line.text]
    signers = {cell[:2] for line, cell in cells if _who_wrote(line.text, people) == "signer"}
    for line, (table, row, column) in cells:
        who = _who_wrote(line.text, people)
        if who == "signer" or (table, row) in signers:
            continue
        own_cell = [x.text for x, c in cells if c == (table, row, column)]
        below = own_cell[own_cell.index(line.text) + 1 :]
        named = _kind(line.text, people) == "name"
        stranger = named and bool(below) and people.is_title(below[0])
        if who != "other" and not named:
            continue
        heads = [normalize_ar(x.text) for x, c in cells if c[0] is table and c[1] < row]
        heads += [normalize_ar(x.text) for x, c in cells if c[:2] == (table, row) and c[2] < column]
        listed = any(_NAMES_HEAD.match(head) for head in heads)
        signs = listed and any(
            _SIGN_HEAD.match(normalize_ar(x.text)) for x, c in cells if c[0] is table and c[1] < row
        )
        if signs or (not listed and (who == "other" or stranger)):
            return Closing("unclear", line.text.splitlines()[0])
    return Closing("keep")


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
