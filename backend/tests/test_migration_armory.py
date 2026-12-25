"""Migrations 0126, 0149 and 0151: seed, schema parity, kept stock and reversible upgrades."""

from collections.abc import Iterator
from pathlib import Path
from sqlite3 import Connection as SQLiteConnection

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Connection, Engine, create_engine, event, inspect
from sqlalchemy.exc import IntegrityError

from app.db.models import Base

ROOT = Path(__file__).resolve().parents[2]
REVISION = "0126_armory"
PARENT = "0125_employee_added_source"
STORE_PARENT = "0148_training"
STORE = "0149_armory_store"
PAPER_COMPANY = "0151_armory_paper_stationery"
TABLES = {
    "armory_safes",
    "armory_shift_policies",
    "armory_items",
    "armory_kits",
    "armory_kit_items",
    "armory_batches",
    "armory_stock",
    "armory_guard_qualifications",
    "armory_postings",
    "armory_serials",
    "armory_assignments",
    "armory_assignment_lines",
    "armory_posting_lines",
    "armory_count_lines",
    "armory_discrepancies",
    "armory_decisions",
}

# Preset key, EN/AR names, kind, category, drawing, from the approved catalogue.
ITEMS = """\
rifle|Sultan rifle|بندقية سلطان|firearm|firearms|rifle
pistol|Caracal pistol|مسدس كراكال|firearm|firearms|pistol
rifle-mag|Sultan rifle magazine|مخزن بندقية سلطان|quantity|accessories|magazine
rifle-rod|Rifle cleaning rod|حربة تنظيف بندقية|quantity|accessories|rod
rifle-tool|Sultan rifle tool|مفتاح بندقية سلطان|quantity|accessories|tool
sling|Sultan rifle sling|حمالة بندقية سلطان|quantity|accessories|sling
scabbard|Sultan rifle scabbard|غمد بندقية سلطان|quantity|accessories|scabbard
foregrip|Fore grip|مقبض أمامي|quantity|accessories|grip
adapter|Firing adapter|محول إطلاق|quantity|accessories|adapter
pistol-mag|Caracal pistol magazine|مخزن مسدس كراكال|quantity|accessories|magazine
pistol-case|Caracal pistol case|شنطة مسدس كراكال|quantity|accessories|case
pistol-rod|Pistol cleaning rod|حربة تنظيف مسدس|quantity|accessories|rod
pistol-tool|Caracal pistol tool|مفتاح مسدس كراكال|quantity|accessories|tool
right-holster|Right holster|غمد مسدس يمين|quantity|accessories|holster
left-holster|Left holster|غمد مسدس شمال|quantity|accessories|holster
rifle-rounds|Sultan rifle rounds|عتاد بندقية سلطان|ammunition|ammo|rounds
pistol-rounds|Caracal pistol rounds|عتاد مسدس كراكال|ammunition|ammo|rounds
taser|Taser|مسدس كهربائي|serial|nonlethal|taser
spray|Tear-gas spray|بخاخ مسيل للدموع|expiry|nonlethal|spray
cartridge|Taser cartridge|خرطوشة مسدس كهربائي|expiry|nonlethal|cartridge
cuffs|Steel handcuffs|قيد يدوي حديد|quantity|restraints|cuffs
leg-irons|Steel leg irons|قيد رجل حديد|quantity|restraints|leg-irons
plastic|Plastic restraints|قيود بلاستيكية|quantity|restraints|plastic
leg-key|Leg-iron key|مفتاح قيد رجل|quantity|restraints|key
cuff-key|Handcuff key|مفتاح قيد يدوي|quantity|restraints|key
baton|Riot baton|عصا شغب|quantity|riot|baton
helmet|Riot helmet|خوذة شغب|quantity|riot|helmet
shield|Riot shield|ترس شغب|quantity|riot|shield
riot-suit|Riot gear suit|بدلة مكافحة الشغب|serial|riot|riot-suit
radio|TETRA radio|جهاز تترا|serial|comms|radio
wand|Hand wand|عصا تفتيش كهربائية|serial|comms|wand
bodycam|Body camera|كاميرا صدرية محمولة|serial|comms|bodycam"""


@pytest.fixture
def at_parent(tmp_path: Path) -> Iterator[tuple[Config, Engine]]:
    url = f"sqlite:///{tmp_path / 'armory.db'}"
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, PARENT)
    engine = create_engine(url)

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection: SQLiteConnection, _record: object) -> None:
        connection.execute("PRAGMA foreign_keys = ON")

    try:
        with engine.begin() as connection:
            connection.exec_driver_sql(
                "INSERT INTO employees (id, name_en, created_at, updated_at) "
                "VALUES ('TEST-ARMORY', 'Synthetic employee', '2026-01-01', '2026-01-01')"
            )
            connection.exec_driver_sql(
                "INSERT INTO users (id, email, password_hash, employee_id) "
                "VALUES (9001, 'armory@example.invalid', 'not-a-password', 'TEST-ARMORY')"
            )
            connection.exec_driver_sql(
                "INSERT INTO vehicle_sites (id, name_en, name_ar, created_at) "
                "VALUES (9001, 'Synthetic site', 'موقع اختباري', '2026-01-01')"
            )
            connection.exec_driver_sql(
                "INSERT INTO uniform_items "
                "(id, name_en, name_ar, group_key, drawing, tracking, archived_at) "
                "VALUES (9001, 'Synthetic uniform item', 'زي اختباري', "
                "'formal', 'polo', 'holder', '2026-01-01')"
            )
        yield config, engine
    finally:
        engine.dispose()


def _legacy_rows(connection: Connection) -> list[tuple]:
    return [
        tuple(connection.exec_driver_sql(f"SELECT * FROM {table} WHERE id = ?", (key,)).one())
        for table, key in (
            ("employees", "TEST-ARMORY"),
            ("users", 9001),
            ("vehicle_sites", 9001),
            ("uniform_items", 9001),
        )
    ]


def _assert_seed(connection: Connection) -> None:
    items = connection.exec_driver_sql(
        "SELECT preset_key, name_en, name_ar, kind, category, drawing, created_by_id "
        "FROM armory_items"
    ).all()
    assert len(items) == 32
    assert set(items) == {(*line.split("|"), None) for line in ITEMS.splitlines()}
    assert set(
        connection.exec_driver_sql(
            "SELECT k.code, k.name_en, k.name_ar, i.preset_key FROM armory_kits k "
            "LEFT JOIN armory_items i ON i.id = k.firearm_item_id"
        )
    ) == {
        ("rifle", "Sultan rifle kit", "طقم بندقية سلطان", "rifle"),
        ("pistol", "Caracal pistol kit", "طقم مسدس كراكال", "pistol"),
        ("equipment", "Equipment only", "معدات فقط", None),
    }
    assert set(
        connection.exec_driver_sql(
            "SELECT k.code, i.preset_key, l.role, l.default_qty, s.preset_key "
            "FROM armory_kit_items l JOIN armory_kits k ON k.id = l.kit_id "
            "JOIN armory_items i ON i.id = l.item_id "
            "LEFT JOIN armory_items s ON s.id = l.substitutes_item_id"
        )
    ) == {
        ("rifle", "rifle-mag", "default", 2, None),
        ("rifle", "sling", "default", 1, None),
        ("rifle", "rifle-rounds", "default", 30, None),
        ("pistol", "pistol-mag", "default", 2, None),
        ("pistol", "right-holster", "default", 1, None),
        ("pistol", "left-holster", "alternative", 0, "right-holster"),
        ("pistol", "pistol-rounds", "default", 12, None),
    } | {
        (kit, item, "optional", 0, None)
        for kit in ("rifle", "pistol", "equipment")
        for item in ("radio", "bodycam", "taser", "cuffs")
    }
    for table in TABLES - {"armory_items", "armory_kits", "armory_kit_items"}:
        assert connection.exec_driver_sql(f"SELECT count(*) FROM {table}").scalar_one() == 0, table


def _schema(connection: Connection, table: str) -> dict[str, object]:
    """Columns, keys and named rules, independent of how a table was rebuilt."""
    view = inspect(connection)
    indexes = connection.exec_driver_sql(
        "SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
        (table,),
    ).scalars()
    table_sql = connection.exec_driver_sql(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?", (table,)
    ).scalar_one()
    return {
        "autoincrement": "AUTOINCREMENT" in table_sql.upper(),
        "columns": {
            (row[1], row[2], row[3], row[4], row[5])
            for row in connection.exec_driver_sql(f"PRAGMA table_info({table})")
        },
        "indexes": {sql.replace('"', "") for sql in indexes},
        "checks": {
            (row["name"], row["sqltext"].replace('"', ""))
            for row in view.get_check_constraints(table)
        },
        "uniques": {
            (row["name"], tuple(row["column_names"])) for row in view.get_unique_constraints(table)
        },
        "foreign_keys": {
            (tuple(row["constrained_columns"]), row["referred_table"])
            for row in view.get_foreign_keys(table)
        },
    }


def test_armory_schema_seed_and_round_trip(at_parent: tuple[Config, Engine]) -> None:
    config, engine = at_parent
    with engine.connect() as connection:
        legacy_tables = set(inspect(connection).get_table_names())
        legacy_rows = _legacy_rows(connection)

    command.upgrade(config, REVISION)
    with engine.connect() as migrated:
        assert set(inspect(migrated).get_table_names()) == legacy_tables | TABLES
        assert _legacy_rows(migrated) == legacy_rows
        _assert_seed(migrated)

    command.downgrade(config, PARENT)
    with engine.connect() as connection:
        assert set(inspect(connection).get_table_names()) == legacy_tables
        assert _legacy_rows(connection) == legacy_rows

    command.upgrade(config, REVISION)
    with engine.connect() as connection:
        assert set(inspect(connection).get_table_names()) == legacy_tables | TABLES
        assert _legacy_rows(connection) == legacy_rows
        _assert_seed(connection)


def test_armory_constraints_enforced_by_sqlite(at_parent: tuple[Config, Engine]) -> None:
    config, engine = at_parent
    command.upgrade(config, REVISION)
    with engine.begin() as connection:
        with pytest.raises(IntegrityError, match="ck_armory_items_firearms"):
            connection.exec_driver_sql(
                "INSERT INTO armory_items (name_en, name_ar, kind, category, drawing) "
                "VALUES ('Synthetic invalid item', 'عنصر اختباري', 'firearm', 'accessories', 'rifle')"
            )
        connection.exec_driver_sql(
            "INSERT INTO armory_safes (id, name_en, name_ar, created_at, created_by_id) "
            "VALUES (1, 'Synthetic safe', 'خزنة اختبارية', '2026-01-01', 9001)"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_postings (id, kind, safe_id, occurred_on, created_at, created_by_id) "
            "VALUES (?, ?, 1, '2026-01-01', '2026-01-01', 9001)",
            [(1, "opening"), (2, "shift_issue"), (3, "custody")],
        )
        insert_serial = (
            "INSERT INTO armory_serials (item_id, serial_code, safe_id, state, state_at, last_posting_id) "
            "SELECT id, 'SYNTHETIC-SERIAL-01', ?, ?, ?, 1 FROM armory_items WHERE preset_key = 'rifle'"
        )
        live = (1, "in_safe", "2026-01-01")
        assert connection.exec_driver_sql(insert_serial, live).rowcount == 1
        with pytest.raises(IntegrityError, match=r"armory_serials\.serial_code"):
            connection.exec_driver_sql(insert_serial, live)
        assert connection.exec_driver_sql(insert_serial, (None, None, None)).rowcount == 1

        connection.exec_driver_sql(
            "INSERT INTO armory_assignments "
            "(posting_id, holder_kind, holder_employee_id, kit_id, firearm_open) "
            "SELECT 2, 'person', 'TEST-ARMORY', id, 1 FROM armory_kits WHERE code = 'rifle'"
        )
        insert_site_assignment = (
            "INSERT INTO armory_assignments "
            "(posting_id, holder_kind, holder_safe_id, supervisor_employee_id, kit_id, firearm_open) "
            "SELECT 3, 'site', 1, 'TEST-ARMORY', id, ? FROM armory_kits WHERE code = 'rifle'"
        )
        with pytest.raises(IntegrityError, match="uq_armory_assignments_open_firearm"):
            connection.exec_driver_sql(insert_site_assignment, (1,))
        assert connection.exec_driver_sql(insert_site_assignment, (0,)).rowcount == 1

        with pytest.raises(IntegrityError, match="ck_armory_postings_void"):
            connection.exec_driver_sql(
                "UPDATE armory_postings SET voided_at = '2026-01-01' WHERE id = 1"
            )
        assert (
            connection.exec_driver_sql(
                "UPDATE armory_postings SET voided_at = '2026-01-01', voided_by_id = 9001, "
                "void_reason = 'Synthetic correction' WHERE id = 1"
            ).rowcount
            == 1
        )


# Reflection cannot read expression indexes; ``_schema`` compares their stored SQL instead.
@pytest.mark.filterwarnings("ignore:Skipped unsupported reflection")
def test_store_migration_keeps_office_stock_and_matches_the_models(
    at_parent: tuple[Config, Engine],
) -> None:
    config, engine = at_parent
    command.upgrade(config, STORE_PARENT)
    # The shape of the office database: a site-linked safe, a second safe and one receipt.
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "INSERT INTO armory_safes (id, name_en, name_ar, vehicle_site_id, duty_unit, duty_post, "
            "created_at, created_by_id) VALUES "
            "(1, 'first', 'قطعة سلاح', 9001, 'Unit', 'Post', '2026-12-23', 9001), "
            "(2, 'مستودع السلاح', 'مستودع السلاح', NULL, NULL, NULL, '2026-12-23', 9001)"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_postings (id, kind, safe_id, occurred_on, created_at, created_by_id) "
            "VALUES (1, 'receipt', 2, '2026-12-23', '2026-12-23', 9001), "
            "(2, 'custody', 2, '2026-12-23', '2026-12-23', 9001)"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_stock (safe_id, item_id, on_hand) "
            "SELECT 2, id, 60 FROM armory_items WHERE preset_key = 'rifle-mag'"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_serials "
            "(item_id, serial_code, safe_id, state, state_at, last_posting_id) "
            "SELECT id, 'SR-1', 2, 'in_safe', '2026-12-23', 1 FROM armory_items "
            "WHERE preset_key = 'rifle'"
        )
        before = {
            table: connection.exec_driver_sql(f"SELECT * FROM {table} ORDER BY id").mappings().all()
            for table in ("armory_safes", "armory_items", "armory_stock", "armory_serials")
        }

    command.upgrade(config, STORE)
    command.upgrade(config, PAPER_COMPANY)
    orm = create_engine("sqlite://")
    try:
        tables = [
            table for name, table in Base.metadata.tables.items() if name.startswith("armory_")
        ]
        assert {table.name for table in tables} == TABLES | {"armory_paper_files"}
        Base.metadata.create_all(orm, tables=tables)
        with engine.connect() as migrated, orm.connect() as expected:
            for table in tables:
                assert _schema(migrated, table.name) == _schema(expected, table.name), table.name
            assert migrated.exec_driver_sql("PRAGMA foreign_key_check").all() == []
    finally:
        orm.dispose()
    with engine.begin() as connection:
        # Papers from before 0151 carry no company: they were printed for PROTECT.
        assert connection.exec_driver_sql(
            "SELECT id, stationery FROM armory_postings ORDER BY id"
        ).all() == [(1, None), (2, None)]
        assert connection.exec_driver_sql(
            "SELECT id, name, work_site FROM armory_safes ORDER BY id"
        ).all() == [(1, "قطعة سلاح", "موقع اختباري"), (2, "مستودع السلاح", "Al-Wathbah-1")]
        assert connection.exec_driver_sql(
            "SELECT i.name, k.on_hand FROM armory_stock k JOIN armory_items i ON i.id = k.item_id"
        ).all() == [("مخزن بندقية سلطان", 60)]
        # Two open firearm Handings to one person, neither with a kit.
        connection.exec_driver_sql(
            "INSERT INTO armory_assignments (posting_id, holder_kind, holder_employee_id) "
            "VALUES (2, 'person', 'TEST-ARMORY')"
        )

    command.downgrade(config, STORE_PARENT)
    with engine.connect() as connection:
        after = {
            table: connection.exec_driver_sql(f"SELECT * FROM {table} ORDER BY id").mappings().all()
            for table in ("armory_items", "armory_stock", "armory_serials")
        }
        assert after == {table: before[table] for table in after}
        assert connection.exec_driver_sql(
            "SELECT name_ar, vehicle_site_id FROM armory_safes ORDER BY id"
        ).all() == [("قطعة سلاح", 9001), ("مستودع السلاح", None)]
        assert (
            connection.exec_driver_sql(
                "SELECT k.code FROM armory_assignments a JOIN armory_kits k ON k.id = a.kit_id"
            ).scalar_one()
            == "equipment"
        )
    command.upgrade(config, STORE)


@pytest.mark.filterwarnings("ignore:Skipped unsupported reflection")
@pytest.mark.parametrize("table", ["armory_items", "armory_safes"])
def test_store_upgrade_refuses_repeated_names_before_any_change(
    at_parent: tuple[Config, Engine], table: str
) -> None:
    config, engine = at_parent
    command.upgrade(config, STORE_PARENT)
    extra, values = (
        ("kind, category, drawing", "'quantity', 'accessories', 'tool'")
        if table == "armory_items"
        else ("created_at, created_by_id", "'2026-12-23', 9001")
    )
    with engine.begin() as connection:
        connection.exec_driver_sql(
            f"INSERT INTO {table} (id, name_en, name_ar, {extra}) "
            f"VALUES (901, 'one', 'Glock', {values}), (902, 'two', 'glock', {values})"
        )

    with pytest.raises(RuntimeError, match="901: Glock"):
        command.upgrade(config, STORE)

    with engine.begin() as connection:
        connection.exec_driver_sql(f"UPDATE {table} SET name_ar = 'Glock 2' WHERE id = 902")
    command.upgrade(config, STORE)


@pytest.mark.filterwarnings("ignore:Skipped unsupported reflection")
def test_store_downgrade_restores_open_firearms_and_survives_a_reused_name(
    at_parent: tuple[Config, Engine],
) -> None:
    config, engine = at_parent
    command.upgrade(config, STORE)
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "INSERT INTO armory_items (name, kind, category, drawing) "
            "VALUES ('Taser', 'quantity', 'nonlethal', 'taser')"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_safes (id, name, created_at, created_by_id) "
            "VALUES (1, 'Safe', '2026-12-23', 9001)"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_postings (id, kind, safe_id, occurred_on, created_at, created_by_id) "
            "VALUES (1, 'custody', 1, '2026-12-23', '2026-12-23', 9001)"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_serials (id, item_id, serial_code, safe_id, state, state_at, "
            "last_posting_id) SELECT 1, id, 'SR-1', NULL, NULL, NULL, 1 FROM armory_items "
            "WHERE preset_key = 'rifle' UNION ALL SELECT 2, id, 'SR-2', NULL, NULL, NULL, 1 "
            "FROM armory_items WHERE preset_key = 'rifle'"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_assignments (posting_id, holder_kind, holder_employee_id) "
            "VALUES (1, 'person', 'TEST-ARMORY')"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_assignment_lines "
            "(assignment_id, position, item_id, serial_id, qty, remaining_qty) "
            "SELECT 1, id, item_id, id, 1, 1 FROM armory_serials"
        )
        connection.exec_driver_sql(
            "INSERT INTO armory_paper_files "
            "(posting_id, path, name, media_type, size, uploaded_at, uploaded_by_id) "
            "VALUES (1, 'x', 'x.pdf', 'application/pdf', 1, '2026-12-23', 9001)"
        )

    with pytest.raises(RuntimeError, match="TEST-ARMORY"):
        command.downgrade(config, STORE_PARENT)

    with engine.begin() as connection:
        assert (
            connection.exec_driver_sql("SELECT count(*) FROM armory_paper_files").scalar_one() == 1
        )
        connection.exec_driver_sql(
            "UPDATE armory_assignment_lines SET remaining_qty = 0 WHERE serial_id = 2"
        )
    command.downgrade(config, STORE_PARENT)
    with engine.connect() as connection:
        assert (
            connection.exec_driver_sql("SELECT firearm_open FROM armory_assignments").scalar_one()
            == 1
        )
        assert (
            connection.exec_driver_sql(
                "SELECT name_en FROM armory_items WHERE preset_key = 'taser'"
            ).scalar_one()
            == "مسدس كهربائي"
        )
