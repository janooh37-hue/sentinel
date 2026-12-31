"""Whose name closes a paper written in Word, and how to put the signer's there.

A Word-written paper is signed on a copy of the author's own file, so the typed closing
stays unless it is changed. ``read_closing`` decides from the text alone; ``apply_closing``
applies that decision to the signed copy.

The rule is proof, not suspicion. The closing block is what follows the last line of letter
text. Another manager's name is replaced only when it stands alone in that block,
in the body, in the standard place. An unfamiliar title requires the signer's explicit
confirmation of the original lines. It never supplies evidence of the signer's name.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from difflib import SequenceMatcher
from itertools import chain, pairwise
from pathlib import Path
from typing import Any, Final, Literal

from docx import Document
from docx.document import Document as WordDocument
from docx.oxml.ns import qn
from docx.text.paragraph import Paragraph

from app.core._docx_helpers import wrap_paragraph_in_bookmark
from app.core.book_text import normalize_ar
from app.core.constants import DEFAULT_MANAGER_TITLE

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
    r"للتفضل|و?تفضلوا|و?ا?ت?قبلوا|ولكم|يرجي|نرجو|لاتخاذ|لاجراء|شاكرين|مع\s|والسلام|والله|تحيه\s|هذا\s|ولا\s|التوقيع|الاسم\W*$"
    r"|.*\b(?:ال)?(?:شكر|احترام|تقدير|احاطه|تحيه|تحيات|تحياتي|تحياتنا)\b|.*\bللعلم\b"
    r"|.*\b(?:regards|sincerely|faithfully|respectfully|thank)\b",
    re.IGNORECASE,
)
_TITLE: Final = re.compile(
    r"(?:ع\s*[\\/.]\s*)?(?:ال)?(?:مدير|منسق|اخصايي|موظف|كاتب|محاسب|مهندس|نائب|مساعد|رييس|رئيس|مشرف|مسوول|مسؤول|قايد|قائد|ضابط)"
    r"|(?:[a-z&]+\s+){0,5}(?:manager|director|supervisor|head|officer)"
    r"(?:\s*(?:of\b|[-\u2013\u2014,(]).*)?$",
    re.IGNORECASE,
)
#: A date, a telephone or reference number, or a label with nothing after it.
_NOTE: Final = re.compile(r".*\d{3}|.*\d\s*/\s*\d|(?:\S+\s+){0,2}\S+\s*:\s*$")
_ITEM: Final = re.compile(r"^\s*(?:\d+\s*[-.)\u2013]|[•·▪●*\-])")
#: What a contact line, a reference or a listed document starts with.
_CONTACT: Final = re.compile(
    r"\W*(?:ال)?(?:هاتف|فاكس|بريد|تحويله|رقم|تاريخ|ملاحظ|موضوع|مرجع|نسخه|نسخ|صوره|صور|كشف|نموذج|قائمه|تقرير|جدول|tel|fax|e-?mail|date|ref)",
    re.IGNORECASE,
)
_NAMES_HEAD: Final = re.compile(
    r".*\b(?:ال)?(?:اسم|اسماء|موظف|موظفين|names?|employee)\b", re.IGNORECASE
)
_SIGN_HEAD: Final = re.compile(r".*(?:توقيع|اعتماد|معتمد|ختم|signature|approved)", re.IGNORECASE)
# A heading starts a new section; a recipient such as «قسم الاعتمادات المالية» does not.
_SIGN_SECTION: Final = re.compile(
    r".*(?:توقيع|ختم|signature)"
    r"|\W*(?:(?:ال)?(?:اعتماد|معتمد)|approved)\b"
    r"|.*(?:اعتماد|معتمد|approved)\s*[:/]",
    re.IGNORECASE,
)
#: Words of a sentence, never of a name. «على» is not one: normalized, it is the name «علي».
_SENTENCE: Final = re.compile(
    r".*\b(?:لكم|من|في|الي|ان|التي|الذي|هذا|هذه|تم|يرجي|نرجو|the|to|is|we|you|your|please)\b",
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
_PREFIX_WORDS: Final = _RANKS | _LABELS
_PREFIX_LABELS: Final = {
    "اعتماد",
    "الفاضل",
    "اعداد",
    "المفوض بالتوقيع",
    "اسم الموظف",
    "مقدم الطلب",
    "معد التقرير",
    "approved by",
    "prepared by",
    "المسمي الوظيفي",
    "job title",
}
#: One wrong letter in the signer's own name is still the signer.
_SAME_NAME: Final = 0.95
_MAX_NAME_WORDS: Final = 7
_MAX_TITLE_WORDS: Final = 12

Who = Literal["signer", "other", "unknown"]


@dataclass(frozen=True, slots=True)
class Closing:
    """``keep``: sign as written. ``replace``: ``name`` belongs to another manager.
    ``unclear``: neither is proven; ``name`` is who seems to close it, empty for nobody."""

    action: Literal["keep", "replace", "unclear"]
    name: str = ""
    name_paragraph: Any | None = None
    title_paragraph: Any | None = None
    #: The line the signature image belongs to.
    anchor: Any | None = None
    lines: tuple[str, ...] = ()
    requires_confirmation: bool = False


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
            self.is_known_title(text, stored_only=True)
            or (
                len(words) <= _MAX_TITLE_WORDS
                and _TITLE.match(normalize_ar(_NOISE.sub("", text))) is not None
            )
        )

    def is_replaceable_title(self, text: str, *, under_signer: bool = False) -> bool:
        """Only the signer's own next line can be reviewed with an unfamiliar first
        word. This exception must not justify deleting text or ignoring another line."""
        if self.is_known_title(text, stored_only=True):
            return True
        words = _title_words(text)
        if not words:
            return False
        for title in map(_title_words, (*self.titles, DEFAULT_MANAGER_TITLE)):
            if words == title:
                return True
            if len(words) >= 3 and len(words) == len(title) - 1:
                remaining = iter(title)
                if all(word in remaining for word in words):
                    return True
            # Preserve the old eligibility boundary for omissions and several
            # spelling slips. A shared prefix cannot vouch for a new final word.
            if (
                len(words) <= len(title)
                and words[-1] in title
                and (under_signer or self.is_title(text))
                and SequenceMatcher(None, "".join(words), "".join(title)).ratio() >= 0.8
            ):
                return True
        return False

    def is_known_title(self, text: str, *, stored_only: bool = False) -> bool:
        """Only waive review for omissions when signing as written. They do not
        prove a closing, authorize a replacement or excuse a spelling change."""
        words = _title_words(text)
        if not words:
            return False
        # Join after normalizing each word so spacing differences can coexist
        # with «شؤون» / «شئون». Never substitute a name like «منير» for «مدير».
        joined = "".join(words)
        titles = self.titles if stored_only else chain(self.titles, (DEFAULT_MANAGER_TITLE,))
        for title in map(_title_words, titles):
            if joined == "".join(title):
                return True
            if not stored_only and 3 <= len(words) < len(title):
                remaining = iter(title)
                if all(word in remaining for word in words):
                    return True
        return False


def _title_words(text: str) -> list[str]:
    words = _words(text)
    if words and words[-1] in {"بالانابه", "acting"}:
        words.pop()
    if words and words[0] == "acting":
        words.pop(0)
    return [word.replace("ئ", "ؤ") for word in words]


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
                else "\t"
                if node.tag == qn("w:tab")
                else "\n"
            )
    return "".join(parts)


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
        lines.append(_Line(Paragraph(p, doc._body), _text(p).strip(), group, cell, marked))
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
    plain = normalize_ar(text)
    if _CC.match(plain) or _BULLET_COPY.match(plain):
        return "copy"
    who = _who_wrote(text, people)
    if who != "unknown":
        alone = who == "signer" or any(people.who(x) == "other" for x in _parts(text, people))
        return who if alone else "mention"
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
    slot = [(i, k) for i, k in kinds if mark is not None and i >= mark][:2]
    if (
        [k for _, k in slot] == ["signer", "title"]
        and _names_only_signer(lines[slot[0][0]].text, people)
        and not _holds_a_name(lines[slot[1][0]].text, people)
        and not any(people.is_title(part) for part in _split(lines[slot[0][0]].text))
        and _somebody_else(lines, {i for i, _ in slot}, people) is None
    ):
        return _keep(lines, {i for i, _ in slot}, slot[0][0], people)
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

    if others := [at for at, (_, k) in enumerate(block) if k == "other"]:
        return _another(lines, block, others[0], people, marked=marked, moved=mark is not None)
    if not (signers := [at for at, (_, k) in enumerate(block) if k == "signer"]):
        # A table never proves a closing, also when the signer is in it.
        seen = next((lines[i].text for i, k in block if k == "name"), None) or next(
            (x.text for x in lines if x.text and _who_wrote(x.text, people) == "other"), ""
        )
        return Closing("unclear", seen.partition("\n")[0])
    at = signers[0]
    before = [i for i, k in block[:at] if k in {"name", "title"}]
    strangers = [i for (i, k), (_, below) in pairwise(block) if k == "name" and below == "title"]
    if strangers:
        return Closing("unclear", lines[strangers[0]].text)
    # «للتواصل/ فلان» names him too: such a line closes the paper only where a closing stands.
    has_title = at + 1 < len(block) and block[at + 1][1] == "title"
    if _shares_the_line(lines[block[at][0]].text, people):
        return Closing("unclear", lines[block[at][0]].text.splitlines()[0])
    proven = (
        _names_only_signer(lines[block[at][0]].text, people) or has_title or (marked and at == 0)
    )
    if (before and (not proven or (marked and len(before) > 1))) or not proven:
        return Closing("unclear", lines[before[0]].text.splitlines()[0] if before else "")
    mine = {block[at][0]}
    under = [i for i, _ in block[at + 1 : at + 3]]
    # Right under his name another job title is his too; a name-like line may be a person.
    own_title = any(people.is_title(part) for part in _split(lines[block[at][0]].text)) or (
        at > 0 and block[at - 1][1] == "title"
    )
    if at > 0 and block[at - 1][1] == "title":
        mine.add(block[at - 1][0])
    if (
        under
        and not own_title
        and block[at + 1][1] != "aside"
        and (
            has_title
            or not _could_be_a_name(lines[under[0]].text, people)
            or (
                block[at + 1][1] == "name"
                and people.is_replaceable_title(lines[under[0]].text, under_signer=True)
            )
        )
    ):
        if not _holds_a_name(lines[under[0]].text, people):
            mine.add(under[0])
        if len(under) == 2 and people.is_replaceable_title(" ".join(lines[i].text for i in under)):
            mine.add(under[1])
    second = _somebody_else(lines, mine, people)
    if second is not None:
        return Closing("unclear", second.splitlines()[0])
    return _keep(lines, mine, block[at][0], people)


def _place(lines: list[_Line], top: int) -> Any | None:
    """Keep the template slot across any uninterrupted run of blank body paragraphs."""
    for i in range(top - 1, -1, -1):
        if lines[i].text or not _signable(lines[i].paragraph):
            break
        if lines[i].marked:
            return lines[i].paragraph
    for i in (top - 1, top):
        if i >= 0 and _signable(lines[i].paragraph):
            return lines[i].paragraph
    return None


def _review_block(
    lines: list[_Line], block: set[int], name: int, people: _People, *, replacing: bool
) -> tuple[tuple[str, ...], bool]:
    """The stamp has a narrow anchor. The review includes the surrounding closing,
    even across a bookmark, a table or a line that the name check could not classify."""
    top, end = min(block), max(block)
    title = " ".join(lines[i].text for i in sorted(block) if i != name)
    inline: list[str] = []
    written = lines[name].text
    if people.who(written) == "unknown":
        # When a title shares the name paragraph, check the whole remainder, not
        # just a recognized prefix. Preserve labels and ranks handled by who().
        parts = _parts(written, people)
        if len(parts) == 1:
            parts = _split(written, signer_line=True)
        inline = [part for part in parts if people.who(part) != "signer" and _title_words(part)]
    # An omission must match one title across the whole closing, not a different
    # title per fragment. Preserve the old check for separate complete titles.
    stored_only = replacing or bool(title and inline)
    review = bool(title and not people.is_known_title(title, stored_only=stored_only))
    if inline and (stored_only or not people.is_known_title(" ".join(inline))):
        review |= any(not people.is_known_title(part, stored_only=True) for part in inline)
    # Outside the proven block a title may belong to someone else. Keep the
    # stored-title check on both sides of the slot, including in tables.
    for i in range(top - 1, -1, -1):
        text = lines[i].text
        if not text:
            continue
        if people.is_title(text):
            if not people.is_known_title(text, stored_only=True) and not _staff_entry(lines, i):
                top, review = i, True
        elif lines[i].cell is None and _kind(text, people) in {"text", "copy"}:
            break
    # After the slot, show everything up to the copy list. Ordinary notes,
    # enclosures and list entries do not by themselves require a review.
    for i in range(end + 1, len(lines)):
        line = lines[i]
        if not line.text:
            continue
        kind = _kind(line.text, people)
        if line.cell is None and kind == "copy":
            break
        end = i
        if people.is_title(line.text):
            review |= not people.is_known_title(line.text, stored_only=True) and not _staff_entry(
                lines, i
            )
        elif (
            line.cell is None
            and kind != "aside"
            and not (
                _ITEM.match(line.text)
                or normalize_ar(line.text).startswith("يرفق ")
                or _CONTACT.match(normalize_ar(line.text))
                or _SENTENCE.match(normalize_ar(line.text))
            )
        ):
            review = True
    # Do not trim, normalize or discard internal blank lines.
    return tuple(_text(lines[i].paragraph._p) for i in range(top, end + 1)), review


def _keep(lines: list[_Line], block: set[int], signer: int, people: _People) -> Closing:
    """Sign as written, over this very block: his name may stand elsewhere too."""
    anchor = _place(lines, min(block))
    if anchor is None:
        return Closing("unclear", lines[min(block)].text.splitlines()[0])
    original, review = _review_block(lines, block, signer, people, replacing=False)
    return Closing(
        "keep",
        anchor=anchor,
        lines=original,
        requires_confirmation=review,
    )


def _split(text: str, *, signer_line: bool = False) -> list[str]:
    """Short prefixes need not prove the closing and may be labels on notes.
    On a signer's line, check them for another name and include titles in review."""
    parts: list[str] = []
    for part, mark in re.findall(r"([^\n/:()،,]*)([\n/:()،,]|$)", _ITEM.sub("", text, count=1)):
        if mark in {"/", ":"}:
            words = _words(part)
            if (
                (not signer_line and len(words) < 3)
                or " ".join(words) in _PREFIX_LABELS
                or all(word.removeprefix("ال") in _PREFIX_WORDS for word in words)
            ):
                continue
        parts += re.split(r"\s+[-\u2013\u2014]\s*|\s*[-\u2013\u2014]\s+", part)
    return [part for part in parts if part.strip()]


def _could_be_a_name(text: str, people: _People) -> bool:
    """Whether a line may name a person, however it is dressed: with a rank or a label, a
    number after it, or a title before or behind him."""
    if people.is_replaceable_title(text):
        return False
    if text.rstrip().endswith(".") and len(_words(text)) > 3:
        return False  # a sentence
    parts = _split(text)
    titled = any(people.is_title(part) for part in parts)
    if titled and ("/" in text or ":" in text):
        # A short prefix before a title can itself be the other person's name.
        parts = _split(text, signer_line=True)
    if any(
        len(_name_words(part)) > _MAX_NAME_WORDS and not people.is_title(part) for part in parts
    ) or (
        len(parts) > 1
        and not titled
        and len(_words(text)) > _MAX_NAME_WORDS
        and all(people.who(part) == "unknown" for part in parts)
    ):
        parts = [part for part in parts if people.who(part) != "unknown"]
    rules = (_CONTACT, _ENCLOSURES, _PHRASE, _SENTENCE)
    if _CONTACT.match(normalize_ar(text)) or _ENCLOSURES.match(normalize_ar(text)):
        return False
    return any(
        2 <= len(_name_words(re.sub(r"\d+", " ", part))) <= _MAX_NAME_WORDS
        and not people.is_title(part)
        and not any(rule.match(normalize_ar(part)) for rule in rules)
        for part in parts
    )


def _somebody_else(lines: list[_Line], block: set[int], people: _People) -> str | None:
    """The one check every signature passes: from the closing *block* to the end of the
    paper, tables included, nobody else may be closing it, and the letter must stand over
    the block. Returns what speaks against it; the copy list may name anybody."""
    top, end = min(block), max(block)

    over = sum(len(_words(x.text)) for x in lines[:top])
    after = [x.text for x in lines[end + 1 :] if x.text and x.cell is None]
    letter = sum(len(_words(x)) for x in after if _kind(x, people) == "text")
    if not over or over <= letter:
        return lines[top].text  # he is the addressee: the letter follows him
    # Over him, back to the letter: a name with a title or a manager, and in the slot any name.
    kinds = [_kind(x.text, people) if x.text else None for x in lines]
    named = [bool(x.text) and _could_be_a_name(x.text, people) for x in lines]
    letters = [
        i
        for i in range(top)
        if lines[i].cell is None
        and (
            (kinds[i] == "text" and not named[i])
            or (kinds[i] == "mention" and len(_words(lines[i].text)) > _MAX_NAME_WORDS)
        )
    ]
    marks = [i for i in range(top) if lines[i].marked and lines[i].cell is None]
    for i in range(letters[-1] + 1 if letters else 0, top):
        line, kind = lines[i], kinds[i]
        if kind is None:
            continue
        if line.cell is not None:
            if letters and _signs_in_table(lines, i, kind, people):
                return line.text
            continue
        in_slot = not marks or i >= marks[-1]
        under = next((k for k in kinds[i + 1 : top] if k is not None), None)
        over_him = next((k for k in reversed(kinds[:i]) if k is not None), None)
        titled = "title" in {under, over_him} or _holds_a_name(line.text, people)
        titled = titled or _name_words(line.text) != _words(line.text)  # a rank or a label
        if kind in {"other", "mention"} or (named[i] and (in_slot or titled)):
            return line.text
    section: Literal["copies", "signature"] | None = None
    for i in range(top, len(lines)):
        line = lines[i]
        if not line.text or i in block:
            continue
        kind = _kind(line.text, people)
        if line.cell is not None:
            if i < end or _signs_in_table(
                lines,
                i,
                kind,
                people,
                copies=section == "copies",
                signature_section=section == "signature",
            ):
                return line.text
            continue
        # Section headings govern the following tables across dates, notes and
        # intervening blank paragraphs. Only a new section or resumed letter ends one.
        plain = normalize_ar(line.text)
        if kind == "copy":
            section = "copies"
        elif _SIGN_SECTION.match(plain):
            section = "signature"
        elif (section == "signature" and _ENCLOSURES.match(plain)) or (
            kind == "text"
            and len(_words(line.text)) > _MAX_NAME_WORDS
            and not (section == "signature" and _CONTACT.match(plain))
        ):
            section = None
        if section == "copies" or (kind == "signer" and not _shares_the_line(line.text, people)):
            continue
        below = next((x.text for x in lines[i + 1 :] if x.text), "")
        item = _ITEM.match(line.text) is not None and not people.is_title(below)
        if kind in {"other", "mention", "title", "signer"} or (
            not item and _could_be_a_name(line.text, people)
        ):
            return line.text
    return None


def _staff_entry(lines: list[_Line], at: int) -> bool:
    """A name column in a staff list, not a signature table."""
    cell = lines[at].cell
    if cell is None:
        return False
    headed = False
    for line in lines:
        c = line.cell
        if c is None or c[0] is not cell[0] or not line.text:
            continue
        text = normalize_ar(line.text)
        if _SIGN_HEAD.match(text):
            return False
        if c[1:] < cell[1:] or (c[1] == 0 and c[2] != cell[2]):
            headed |= _NAMES_HEAD.match(text) is not None
    return headed


def _signs_in_table(
    lines: list[_Line],
    at: int,
    kind: Kind,
    people: _People,
    *,
    copies: bool = False,
    signature_section: bool = False,
) -> bool:
    """Whether this cell may hold somebody who signs, and not an entry of a list."""
    if not signature_section and _staff_entry(lines, at):
        return False
    cell = lines[at].cell
    assert cell is not None
    others = [(x, x.cell) for x in lines if x.cell is not None and x.cell[0] is cell[0] and x.text]
    # A table's own headings take precedence over the preceding body section.
    signs = any(_SIGN_SECTION.match(normalize_ar(x.text)) for x, _ in others)
    if not signs and (copies or _CC.match(normalize_ar(others[0][0].text))):
        return False
    signs = signs or signature_section
    if kind in {"other", "mention"}:
        return True
    if kind == "signer" and not _shares_the_line(lines[at].text, people):
        return False
    near = [
        x.text
        for x, c in others
        if c[1] == cell[1] or (c[2] == cell[2] and abs(c[1] - cell[1]) == 1)
    ]
    titled = _holds_a_name(lines[at].text, people) or any(
        people.is_title(text) for text in near if text != lines[at].text
    )
    return (signs or titled) and _could_be_a_name(lines[at].text, people)


def _names_only_signer(text: str, people: _People) -> bool:
    """His name, alone or with a title or «بالإنابة» beside it."""
    if people.who(text) == "signer":
        return True
    first, *rest = _split(text) or [""]
    return (
        people.who(first) == "signer"
        and not re.search(r"\d", " ".join(rest))
        and not _shares_the_line(text, people)
    )


def _shares_the_line(text: str, people: _People) -> bool:
    """Whether somebody else stands on the signer's own line."""
    if people.who(text) == "signer":
        return False
    return any(
        people.who(part) != "signer" and _could_be_a_name(part, people)
        for part in _split(text, signer_line=True)
    )


def _holds_a_name(text: str, people: _People) -> bool:
    """A title line with a person on it too: «مدير الفرع/ فلان»."""
    parts, words = _split(text, signer_line=True), _words(text)
    for title in map(_words, people.titles):
        # «مدير الفرع    فلان», with nothing but space between them.
        if title and words[: len(title)] == title and len(words) > len(title) + 1:
            return _could_be_a_name(" ".join(words[len(title) :]), people)
    return (
        any(people.is_title(part) for part in parts)
        and not people.is_replaceable_title(text)
        and any(_could_be_a_name(part, people) for part in parts)
    )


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
    label = re.split(r"[/:]", name.text)[0] if re.search(r"[/:]", name.text) else ""
    if (
        len(_parts(name.text, people)) > 1
        or people.who(name.text) != "other"
        or any(word.removeprefix("ال") in _LABELS for word in _words(label))
    ):
        return refused  # more than his name and rank is on the line: «عن/ فلان»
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
        titled = any(people.is_title(part) for part in _split(re.sub(r"\d", "", lines[i].text)))
        harmless = i < top or _ENCLOSURES.match(normalize_ar(lines[i].text))
        if kind == "aside" and not titled and harmless:
            continue
        # A short sentence higher up is not a second person; anything closer may be.
        if kind != "name" or i > top or i == top - 1 or marked:
            return refused
    if not marked and top and lines[top - 1].cell is None and lines[top - 1].text:
        return refused  # joined to the letter: «يرجى تسهيل مهمة السيد» and then his name
    above = next((x for x in reversed(lines[:top]) if x.text and x.cell is None), None)
    if above is not None and above.text.rstrip().endswith((":", "/")):
        return refused  # the letter names him: «يرجى تسهيل مهمة السيد:»
    anchor = _place(lines, top)
    paragraphs = [name.paragraph] if title is None else [name.paragraph, lines[title].paragraph]
    if anchor is None or not all(_signable(paragraph) for paragraph in paragraphs):
        return refused
    selected = {index} if title is None else {index, title}
    if _somebody_else(lines, selected, people) is not None:
        return refused
    original, review = _review_block(lines, selected, index, people, replacing=True)
    return Closing(
        "replace",
        name.text,
        name.paragraph,
        lines[title].paragraph if title is not None else None,
        anchor,
        original,
        review,
    )


def read_closing(
    document: WordDocument,
    *,
    signer_names: Sequence[str],
    other_names: Sequence[str],
    titles: Sequence[str],
) -> Closing:
    """Inspect an in-memory document without changing it. Supply the stored Managers titles."""
    return _read(document, _People(signer_names, other_names, titles))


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


def apply_closing(
    docx_path: Path | str,
    *,
    signer_names: Sequence[str],
    other_names: Sequence[str],
    titles: Sequence[str],
    name: str,
    title: str,
    expected_lines: tuple[str, ...],
) -> bool:
    """Prepare the signed copy: another manager's closing takes *name* and *title*, and the
    signature mark goes to the line over the closing. False when neither is proven."""
    doc = Document(str(docx_path))
    closing = read_closing(doc, signer_names=signer_names, other_names=other_names, titles=titles)
    if closing.lines != expected_lines or closing.action != ("replace" if name else "keep"):
        return False
    if closing.action == "replace":
        if not _set_text(closing.name_paragraph, name):
            return False
        if closing.title_paragraph is not None:
            _set_text(closing.title_paragraph, title)
    _move_mark(doc, closing.anchor)
    doc.save(str(docx_path))
    return True
