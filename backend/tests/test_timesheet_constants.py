"""Column D prints English nationalities; the DB stores Arabic, with variants."""

import pytest

from app.core.constants import (
    ARABIC_MONTHS,
    DESIGNATION_SEED,
    TIMESHEET_NATIONALITY_LABELS,
    nationality_en,
)


@pytest.mark.parametrize(
    ("arabic", "english"),
    [
        # Every distinct value stored on production employees (2026-11 census),
        # spelled exactly as stored.
        ("الإمارات", "U.A.E"),
        ("الامارات", "U.A.E"),
        ("سلطنة عُمان", "Oman"),
        ("سلطنة عمان", "Oman"),
        ("عمان", "Oman"),
        ("نيبال", "Nepal"),
        ("السودان", "Sudan"),
        ("الأردن", "Jordan"),
        ("اليمن", "Yemen"),
        ("جزر القمر", "Comoros"),
        ("موريتانيا", "Mauritania"),
        ("مصر", "Egypt"),
        ("سوريا", "Syria"),
        ("المغرب", "Morocco"),
        ("الجزائر", "Algeria"),
        ("السعودية", "KSA"),  # the spelling the old 15-key map missed
    ],
)
def test_every_nationality_in_the_database_maps(arabic, english):
    assert nationality_en(arabic) == english


@pytest.mark.parametrize(
    ("variant", "english"),
    [
        ("  الإمارات  ", "U.A.E"),
        ("الإمـــارات", "U.A.E"),  # tatweel
        ("آلامارات", "U.A.E"),  # madda alef
        ("دولة الإمارات العربية المتحدة", "U.A.E"),
        ("الامارات العربيه المتحده", "U.A.E"),  # ta marbuta written as ha
        ("السعوديه", "KSA"),
        ("المملكة العربية السعودية", "KSA"),
        ("سعودية", "KSA"),  # no definite article
        ("سلطنه   عُمَان", "Oman"),  # inner whitespace, tashkeel
        ("دولة الكويت", "Kuwait"),
        ("جمهورية السودان", "Sudan"),
        ("اردن", "Jordan"),
        ("جزر  القُمُر", "Comoros"),
        ("Oman", "Oman"),
        ("UAE", "U.A.E"),
        ("u.a.e.", "U.A.E"),
        ("KSA", "KSA"),
        ("Saudi Arabia", "KSA"),
        ("Kingdom of Saudi Arabia", "KSA"),
        ("Sultanate of Oman", "Oman"),
        ("syria", "Syria"),
        ("الهند", "India"),  # beyond the office's twelve: the catalog's English name
    ],
)
def test_spelling_variants_and_english_input_resolve(variant, english):
    assert nationality_en(variant) == english


@pytest.mark.parametrize(("code", "label"), TIMESHEET_NATIONALITY_LABELS.items())
def test_the_office_labels_read_back_as_themselves(code, label):
    assert nationality_en(label) == label


@pytest.mark.parametrize("unknown", [None, "", "   ", "غير معروف", "Atlantis", "غير محدد"])
def test_an_unrecognised_nationality_returns_none_so_preflight_can_block(unknown):
    assert nationality_en(unknown) is None


def test_arabic_months_are_twelve_and_ordered():
    # Pinned whole: sampling indices lets an adjacent transposition through, and the
    # only symptom is a workbook titled with the wrong month.
    assert ARABIC_MONTHS == (
        "يناير",
        "فبراير",
        "مارس",
        "أبريل",
        "مايو",
        "يونيو",
        "يوليو",
        "أغسطس",
        "سبتمبر",
        "أكتوبر",
        "نوفمبر",
        "ديسمبر",
    )


def test_designation_seed_is_the_16_stable_keys_in_order():
    assert len(DESIGNATION_SEED) == 16
    assert [row[1] for row in DESIGNATION_SEED] == list(range(1, 17))
    assert DESIGNATION_SEED == (
        ("prisons_director", 1, "Prisons Director", "مدير عام الحراسات الأمنية", "main"),
        ("assistant_director", 2, "Ass. Director", "نائب عام مدير الحراسات الأمنية", "main"),
        ("project_manager", 3, "Project Manager", "مديرمركز الإصلاح والتأهيل", "main"),
        ("branch_manager", 4, "Branche Manager", "مدير فرع", "main"),
        ("duty_in_charge", 5, "Duty In charge", "مناوب عام", "main"),
        ("security_supervisor", 6, "Security Supervisor", "مشرف", "main"),
        ("armory_officer", 7, "Armory Officer", "مسؤول قطعة سلاح", "main"),
        ("assistant_security_supervisor", 8, "assistant security supervisor", "مساعد مشرف", "main"),
        ("armory_keeper", 9, "Armory Keeper", "خازن سلاح", "main"),
        (
            "control_room_security_guard",
            10,
            "Control room Security Guard",
            "حارس امن عرفة العمليات",
            "main",
        ),
        ("clinic_security_guard", 11, "Clinic Security Guard", "حارس امن حرس العيادة", "main"),
        (
            "habilitation_security_guard",
            12,
            "Habilitation Security Guard",
            "حارس امن حرس التأهيل",
            "main",
        ),
        ("escort_security_guard", 13, "Escort Security Guard", "حارس امن تنويم مستشفيات", "main"),
        ("messengers", 14, "Messengers", "حارس امن الارساليات", "main"),
        ("security_guard", 15, "Security Guard", "حارس امن", "main"),
        ("driver", 16, "Driver", "سائق", "drivers"),
    )
    assert len({row[0] for row in DESIGNATION_SEED}) == 16
    assert {row[4] for row in DESIGNATION_SEED} == {"main", "drivers"}
