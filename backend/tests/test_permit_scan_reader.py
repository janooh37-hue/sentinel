"""Emirates ID and vehicle licence text into the Arabic permit fields.

The samples follow Tesseract's ``ara+eng`` output for the printed cards: a value sits
between an English and an Arabic label, and mixed lines carry direction marks.
"""

from __future__ import annotations

from app.core.extraction.permit_scan import read_person, read_vehicle

RLM, LRM = "\u200f", "\u200e"

ID_CARD = f"""
Resident Identity Card
رقم الهوية 784-1990-1234567-1 {LRM}ID Number{RLM}
الإسم: محمد أحمد علي حسن
Name: Mohamed Ahmed Ali Hassan
Date of Birth: 01/02/1990 {RLM}تاريخ الميلاد{LRM}
Nationality: Egypt {RLM}الجنسية: مصر{LRM}
Expiry Date 02/03/2026 {RLM}تاريخ الإنتهاء{LRM}
"""

LICENCE = f"""
Vehicle License
Traffic Plate No. 14 / 58216 {RLM}رقم اللوحة خصوصي{LRM}
Place of Issue ABU DHABI {RLM}جهة الإصدار{LRM}
T. C. No. 1234567 {RLM}الرمز المروري{LRM}
Owner {RLM}المالك سالم خلفان الكعبي{LRM}
Exp. Date 14/03/2027 {RLM}تاريخ الانتهاء{LRM}
Reg. Date 15/03/2026 {RLM}تاريخ التسجيل{LRM}
Ins. Exp. 14/04/2027 {RLM}انتهاء التأمين{LRM}
Model 2019 {RLM}الموديل{LRM}
Num. of Pass. 5 {RLM}عدد الركاب{LRM}
Origin JAPAN {RLM}بلد الصنع{LRM}
Veh. Type TOYOTA HILUX PICK UP {RLM}نوع المركبة{LRM}
Colour WHITE {RLM}اللون{LRM}
Engine No. 1GRA123456 {RLM}رقم المحرك{LRM}
"""


def test_person_is_read_in_arabic() -> None:
    assert read_person(ID_CARD) == {
        "uae_id": "784-1990-1234567-1",
        "name": "محمد أحمد علي حسن",
        "nationality": "مصر",
    }


def test_english_nationality_becomes_the_arabic_country() -> None:
    assert read_person("Nationality: India")["nationality"] == "الهند"


def test_english_name_is_kept_when_the_card_has_no_readable_arabic_name() -> None:
    assert read_person("Name: Rakesh Kumar")["name"] == "Rakesh Kumar"


def test_id_number_without_dashes_is_formatted() -> None:
    assert read_person("ID Number 784199012345671")["uae_id"] == "784-1990-1234567-1"


def test_licence_fields_land_in_their_own_boxes_in_arabic() -> None:
    assert read_vehicle(LICENCE) == {
        "plate_no": "14/58216",
        "plate_emirate": "أبوظبي",
        "plate_category": "خصوصي",
        "traffic_no": "1234567",
        "make_model": "تويوتا هايلكس",
        "vehicle_type": "بيك أب",
        "colour": "أبيض",
        "reg_expiry": "2027-03-14",
        "driver_name": "سالم خلفان الكعبي",
    }


def test_values_under_and_before_their_labels() -> None:
    text = "رقم اللوحة\n58216\nأبيض اللون\nMake: Nissan\nModel: Patrol\nModel Year: 2024\n"
    fields = read_vehicle(text)
    assert fields["plate_no"] == "58216"
    assert fields["colour"] == "أبيض"
    assert fields["make_model"] == "نيسان باترول"


def test_plate_code_is_not_the_number_when_the_slash_is_lost() -> None:
    assert read_vehicle("Plate No. 14 58216")["plate_no"] == "14/58216"
    assert read_vehicle("Plate No. A 45213")["plate_no"] == "A 45213"


def test_model_year_is_never_the_vehicle_name() -> None:
    assert "make_model" not in read_vehicle("Model 2019 الموديل")


def test_unknown_model_keeps_its_own_name_after_the_arabic_make() -> None:
    assert read_vehicle("Veh. Type NISSAN X-TRAIL 2020")["make_model"] == "نيسان X-TRAIL"


def test_model_joins_the_make_printed_as_the_vehicle_type() -> None:
    text = "Veh. Type TOYOTA\nModel HILUX"
    assert read_vehicle(text)["make_model"] == "تويوتا هايلكس"


def test_a_make_outside_the_list_stays_with_its_model() -> None:
    assert read_vehicle("Make BYD\nModel ATTO 3")["make_model"] == "BYD ATTO 3"


def test_arabic_model_stays_after_a_latin_make() -> None:
    assert read_vehicle("Make TOYOTA\nModel هايلكس")["make_model"] == "تويوتا هايلكس"


def test_export_and_express_are_not_the_expiry_label() -> None:
    fields = read_vehicle("Plate Category EXPORT\nOwner AL BARQ EXPRESS TRANSPORT LLC")
    assert fields["plate_category"] == "تصدير"
    assert "driver_name" not in fields


def test_prado_is_not_read_as_the_land_cruiser() -> None:
    fields = read_vehicle("Veh. Type TOYOTA LAND CRUISER PRADO")
    assert fields["make_model"] == "تويوتا لاند كروزر برادو"


def test_emirate_is_read_in_any_arabic_spelling() -> None:
    assert read_vehicle("جهة الإصدار أبو ظبي")["plate_emirate"] == "أبوظبي"


def test_a_company_owner_is_not_the_driver() -> None:
    assert "driver_name" not in read_vehicle("Owner شركة الواحة للصيانة المالك")
    assert "driver_name" not in read_vehicle("Owner: AL WAHA MAINTENANCE LLC")


def test_insurance_date_is_not_the_licence_expiry() -> None:
    assert "reg_expiry" not in read_vehicle("Ins. Exp. 14/04/2027")
    assert "reg_expiry" not in read_vehicle("Insurance Expiry: 14/04/2027")


def test_text_layer_stored_in_display_order_is_turned_round() -> None:
    mirrored = "\n".join(
        ("الاسم: سالم خلفان الكعبي"[::-1], "الجنسية: الإمارات"[::-1], "784-1990-1234567-1")
    )
    assert read_person(mirrored) == {
        "uae_id": "784-1990-1234567-1",
        "name": "سالم خلفان الكعبي",
        "nationality": "الإمارات",
    }


def test_unreadable_scan_gives_no_fields() -> None:
    assert read_person("") == {}
    assert read_vehicle("???") == {}
