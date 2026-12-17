from __future__ import annotations

import pytest
from mrz.generator.td1 import TD1CodeGenerator
from mrz.generator.td3 import TD3CodeGenerator

from app.core.extraction.renewal_fields import ConflictingIdentityError, extract_renewal_fields
from app.core.extraction.types import DocType

_ID = "784-1990-1234567-1"
_CARD = f"Resident Identity Card {_ID}"
_ARABIC_DIGITS = str.maketrans("0123456789", "٠١٢٣٤٥٦٧٨٩")
_ARABIC_DOB = "تاريخ الميلاد: 15/01/1990".translate(_ARABIC_DIGITS)


def _td3(number: str = "E12345678") -> str:
    return str(
        TD3CodeGenerator(
            "P", "ARE", "TESTDATA", "SYNTHETICNAME", number, "ARE", "900101", "M", "330101"
        )
    )


def _td1(issuer: str = "ARE", *, serial: str = "987654321", expiry: str = "310919") -> str:
    return str(
        TD1CodeGenerator(
            "ID", issuer, serial, "900101", "M", expiry, "ARE", "TESTDATA", "SYNTHETICNAME"
        )
    )


@pytest.mark.parametrize(
    "printed",
    [
        "DATE OF EXPIRY: 19/09/2031",
        "DATE OF EXPIRY:\n\n19/09/2031",
        "Expiry Date:\n19 SEP 2031",
        "Date of Expiration 19-September-2031",
        "Expiration Date: 2031-09-19",
        "Expiry Date / تاريخ الانتهاء\n19/09/2031".translate(_ARABIC_DIGITS),
        "تاريخ انتهاء الصلاحية: ۱۹ سبتمبر ۲۰۳۱",
    ],
)
def test_explicit_expiry_on_emirates_id(printed):
    extraction = extract_renewal_fields(f"{_CARD} {printed}", "uae_id")

    assert extraction.doc_type is DocType.EMIRATES_ID
    assert extraction.field("uae_id_no").value == _ID
    expiry = extraction.field("expiry")
    assert expiry.value == "2031-09-19"
    assert expiry.confidence >= 0.9


@pytest.mark.parametrize(
    "number",
    [
        "784199012345671",
        "784 1990 1234567 1",
        "784 \N{EN DASH} 1990 \N{EN DASH} 1234567 \N{EN DASH} 1".translate(_ARABIC_DIGITS),
    ],
)
def test_id_format_keeps_number_for_identity_checks(number):
    dob = "تاريخ الميلاد: 01/02/1990".translate(_ARABIC_DIGITS)
    extraction = extract_renewal_fields(f"{number}\n{dob}", "uae_id")

    assert extraction.doc_type is DocType.EMIRATES_ID
    assert extraction.field("uae_id_no").value == _ID
    assert extraction.field("dob").value == "1990-02-01"


@pytest.mark.parametrize("number", [f"{_ID}2", f"A{_ID}", f"{_ID}-2"])
def test_id_does_not_take_a_prefix_of_a_longer_identifier(number):
    extraction = extract_renewal_fields(f"Resident Identity Card\nNumber: {number}", "uae_id")

    assert extraction.field("uae_id_no") is None


@pytest.mark.parametrize(
    "printed",
    [
        "Date of Issue: 19/09/2031",
        "19/09/2031",
        "Expiry Date:\nDate of Issue: 19/09/2031",
        "Expiry Date:\n19/09/2031 Date of Issue",
        "Expiry Date:\n\n\n19/09/2031",
        "Expiry Date: 31/02/2031",
        "Expiry Date: 19/09/20311",
    ],
)
def test_missing_invalid_or_unrelated_date_is_not_an_expiry(printed):
    extraction = extract_renewal_fields(f"{_CARD}\nDate of Birth: 01/02/1990\n{printed}", "uae_id")

    assert extraction.field("dob").value == "1990-02-01"
    assert extraction.field("expiry") is None


def test_repeat_values_keep_the_same_confirmable_expiry():
    repeated = "تاريخ الانتهاء: 19 سبتمبر 2031".translate(_ARABIC_DIGITS)
    text = f"{_CARD}\n784199012345671\nExpiry: 19/09/2031\n{repeated}"

    extraction = extract_renewal_fields(text, "uae_id")

    assert extraction.field("uae_id_no").value == _ID
    assert extraction.field("expiry").value == "2031-09-19"


def test_distinct_printed_expiries_leave_expiry_manual():
    extraction = extract_renewal_fields(
        f"{_CARD}\nExpiry: 19/09/2031\nExpiry Date: 19 SEP 2032\nExpiry: 19/09/2031",
        "uae_id",
    )

    assert extraction.field("expiry") is None
    assert extraction.field("uae_id_no").value == _ID


@pytest.mark.parametrize(
    ("text", "kind"),
    [
        (f"{_CARD}\n784199012345672", "uae_id"),
        (f"{_CARD}\nD.O.B. 01/02/1990\n{_ARABIC_DOB}", "uae_id"),
        (f"{_td3()}\n{_td3('X76543210')}", "passport"),
        (f"{_td3()}\nDate of Birth: 02 JAN 1990", "passport"),
        (f"{_td1()}\n{_ARABIC_DOB}", "uae_id"),
        (f"{_td3()}\n{_td1()}", "passport"),
    ],
)
def test_conflicting_identity_requires_a_new_scan(text, kind):
    with pytest.raises(ConflictingIdentityError):
        extract_renewal_fields(text, kind)


def test_plain_passport_accepts_explicit_expiry_but_never_printed_passport_number():
    extraction = extract_renewal_fields(
        "PASSPORT / جواز السفر\nPassport No: E12345678\nDATE OF EXPIRATION: 19 SEP 2031",
        "passport",
    )

    assert extraction.doc_type is DocType.PASSPORT
    assert extraction.field("expiry").value == "2031-09-19"
    assert extraction.field("passport_no") is None


def test_duplicate_valid_passport_mrz_keeps_checked_identity_and_date():
    mrz = _td3()
    extraction = extract_renewal_fields(f"{mrz}\n{mrz}\nExpiry Date: 1 JAN 2033", "passport")

    assert extraction.field("passport_no").value == "E12345678"
    assert extraction.field("passport_no").confidence >= 0.9
    assert extraction.field("dob").value == "1990-01-01"
    assert extraction.field("expiry").value == "2033-01-01"


def test_two_valid_reads_with_an_ocr_name_difference_keep_the_same_passport():
    mrz = _td3()
    other = mrz.replace("TESTDATA", "TESTOATA")
    result = extract_renewal_fields(f"{mrz}\n{other}", "passport")

    assert result.field("passport_no").value == "E12345678"
    assert result.field("expiry").value == "2033-01-01"
    with pytest.raises(ConflictingIdentityError):
        extract_renewal_fields(f"{mrz}\n{other}\n{_td3('X76543210')}", "passport")
    with pytest.raises(ConflictingIdentityError):
        extract_renewal_fields(f"{mrz}\n{mrz.replace('P<ARE', 'P<GBR')}", "passport")


def test_printed_expiry_that_disagrees_with_passport_mrz_is_not_prefilled():
    extraction = extract_renewal_fields(f"{_td3()}\nExpiry Date: 19 SEP 2031", "passport")

    assert extraction.field("passport_no").value == "E12345678"
    assert extraction.field("expiry") is None


@pytest.mark.parametrize(
    "text",
    [
        "Cover sheet\nDate of Expiry: 19/09/2031",
        _td3().replace("E12345678", "F12345678"),
    ],
)
def test_unknown_or_invalid_passport_read_stays_manual(text):
    extraction = extract_renewal_fields(text, "passport")

    assert extraction.field("passport_no") is None
    assert extraction.field("dob") is None
    assert extraction.field("expiry") is None


def test_wrong_kind_is_not_treated_as_a_renewal_of_expected_kind():
    extraction = extract_renewal_fields(f"{_CARD}\nExpiry Date: 19/09/2031", "passport")

    assert extraction.doc_type is DocType.EMIRATES_ID
    assert extraction.field("expiry") is None


def test_td1_name_noise_does_not_mask_conflicting_card_serials_or_dates():
    zone = _td1()
    text = f"{zone}\n{zone.replace('TESTDATA', 'TESTOATA')}"
    result = extract_renewal_fields(text, "uae_id")
    assert result.field("expiry").value == "2031-09-19"
    assert result.field("dob").value == "1990-01-01"
    for different in (_td1(serial="987654322"), _td1(expiry="320919")):
        with pytest.raises(ConflictingIdentityError):
            extract_renewal_fields(f"{text}\n{different}", "uae_id")


@pytest.mark.parametrize("prefix", ["ID", "IL", "I<"])
def test_checked_emirates_td1_recovers_dates_without_using_the_card_serial_as_id(prefix):
    mrz = _td1().replace("IDARE", prefix + "ARE").replace("\n", "\n\n")
    extraction = extract_renewal_fields(f"{mrz}\n{mrz}", "uae_id")

    assert extraction.doc_type is DocType.EMIRATES_ID
    assert extraction.field("dob").value == "1990-01-01"
    assert extraction.field("expiry").value == "2031-09-19"
    assert extraction.field("expiry").confidence >= 0.9
    assert extraction.field("uae_id_no") is None


@pytest.mark.parametrize(
    "mrz",
    [
        _td1("USA"),
        _td1().replace("310919", "310920"),
        _td1().rsplit("\n", 1)[0],
        _td1().replace("\n", "\nRANDOM NOTES\n", 1),
    ],
)
def test_untrusted_td1_is_not_emirates_date_evidence(mrz):
    extraction = extract_renewal_fields(mrz, "uae_id")

    assert extraction.field("dob") is None
    assert extraction.field("expiry") is None
    assert extraction.field("uae_id_no") is None
