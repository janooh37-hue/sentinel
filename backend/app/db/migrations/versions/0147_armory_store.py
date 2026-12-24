"""Turn the Armory into a plain store: one keeper name, work sites and signed papers.

* Safes and items keep one name (the Arabic one the keepers use) instead of an
  English/Arabic pair; a safe's Fleet site and duty path become a free-text
  work site.
* A Handing no longer needs a kit, and one person may hold several firearms.
* ``armory_paper_files`` holds the scanned signed paper of a posting.
* A posting keeps the id of the request that made it, so a retry never saves twice.

The shift, kit, count and decision tables stay as recorded; nothing writes them.

A downgrade restores the schema, stock, preset names and Fleet site links. It
cannot restore a safe's duty path or the English name of a safe or custom item,
and it removes the signed paper records and request ids: take a database backup first.

Revision ID: 0147_armory_store
Revises: 0146_friday_group_changes
"""

from __future__ import annotations

from collections.abc import Sequence
from importlib import import_module

import sqlalchemy as sa
from alembic import op

revision: str = "0147_armory_store"
down_revision: str | Sequence[str] | None = "0146_friday_group_changes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


# A batch rebuild drops AUTOINCREMENT unless it is asked for again.
AUTOINCREMENT = {"sqlite_autoincrement": True}
NAMED_TABLES = ("armory_items", "armory_safes")


def _nonblank(column: str) -> str:
    return f"length(trim({column})) > 0"


def _index_names(table: str) -> None:
    op.create_index(f"uq_{table}_name_en", table, [sa.text("lower(name_en)")], unique=True)
    op.create_index(f"uq_{table}_name_ar", table, ["name_ar"], unique=True)


def _merge_names(table: str, *drop_columns: str, drop_checks: tuple[str, ...] = ()) -> None:
    with op.batch_alter_table(table, table_kwargs=AUTOINCREMENT) as batch:
        for check in (f"ck_{table}_name_en", f"ck_{table}_name_ar", *drop_checks):
            batch.drop_constraint(check, type_="check")
        batch.alter_column("name_ar", new_column_name="name", existing_type=sa.String(120))
        for column in ("name_en", *drop_columns):
            batch.drop_column(column)
        batch.create_check_constraint(f"ck_{table}_name", _nonblank("name"))


def _split_names(table: str) -> None:
    with op.batch_alter_table(table, table_kwargs=AUTOINCREMENT) as batch:
        batch.drop_constraint(f"ck_{table}_name", type_="check")
        batch.alter_column("name", new_column_name="name_ar", existing_type=sa.String(120))
        batch.add_column(sa.Column("name_en", sa.String(120), nullable=True))
    op.execute(f"UPDATE {table} SET name_en = name_ar")
    with op.batch_alter_table(table, table_kwargs=AUTOINCREMENT) as batch:
        batch.alter_column("name_en", existing_type=sa.String(120), nullable=False)
        batch.create_check_constraint(f"ck_{table}_name_en", _nonblank("name_en"))
        batch.create_check_constraint(f"ck_{table}_name_ar", _nonblank("name_ar"))


def _refuse_name_clashes(table: str) -> None:
    """SQLite commits DDL as it goes, so refuse before the first change."""
    clashes: Sequence[str] = (
        op.get_bind()
        .execute(
            sa.text(
                f"SELECT group_concat(id || ': ' || name_ar, ', ') FROM {table} "
                "GROUP BY lower(name_ar) HAVING count(*) > 1"
            )
        )
        .scalars()
        .all()
    )
    if clashes:
        raise RuntimeError(f"Rename these {table} rows first, names repeat: {'; '.join(clashes)}")


OPEN_FIREARMS = (
    "FROM armory_assignment_lines line "
    "JOIN armory_items item ON item.id = line.item_id "
    "JOIN armory_postings posting ON posting.id = line.assignment_id "
    "JOIN armory_assignments held ON held.posting_id = line.assignment_id "
    "WHERE line.remaining_qty > 0 AND item.kind = 'firearm' AND posting.voided_at IS NULL"
)


def _refuse_several_firearms() -> None:
    """Before 0147 a person holds at most one firearm."""
    holders: Sequence[str] = (
        op.get_bind()
        .execute(
            sa.text(
                "SELECT coalesce(held.holder_employee_id, held.supervisor_employee_id) AS person "
                f"{OPEN_FIREARMS} GROUP BY person HAVING count(*) > 1"
            )
        )
        .scalars()
        .all()
    )
    if holders:
        raise RuntimeError(f"Receive back all but one firearm first from: {', '.join(holders)}")


def upgrade() -> None:
    _refuse_name_clashes("armory_items")
    _refuse_name_clashes("armory_safes")

    # A batch rebuild reflects the tables it refers to, and SQLAlchemy cannot
    # reflect expression indexes: every name index goes first and comes back last.
    for table in NAMED_TABLES:
        op.drop_index(f"uq_{table}_name_en", table_name=table)
        op.drop_index(f"uq_{table}_name_ar", table_name=table)
    _merge_names("armory_items")

    op.drop_index("uq_armory_safes_vehicle_site", table_name="armory_safes")
    op.drop_index("uq_armory_safes_duty_path", table_name="armory_safes")
    op.add_column("armory_safes", sa.Column("work_site", sa.String(120), nullable=True))
    op.execute(
        "UPDATE armory_safes SET work_site = COALESCE("
        "(SELECT name_ar FROM vehicle_sites WHERE id = armory_safes.vehicle_site_id), duty_unit)"
    )
    # The second office safe was created before its site could be chosen.
    op.execute(
        "UPDATE armory_safes SET work_site = 'Al-Wathbah-1' "
        "WHERE name_ar = 'مستودع السلاح' AND work_site IS NULL"
    )
    _merge_names(
        "armory_safes",
        "vehicle_site_id",
        "duty_unit",
        "duty_post",
        drop_checks=("ck_armory_safes_duty_pair",),
    )

    op.drop_index("uq_armory_assignments_open_firearm", table_name="armory_assignments")
    with op.batch_alter_table("armory_assignments") as batch:
        batch.alter_column("kit_id", existing_type=sa.Integer(), nullable=True)
    for table in NAMED_TABLES:
        op.create_index(f"uq_{table}_name", table, [sa.text("lower(name)")], unique=True)

    op.add_column("armory_postings", sa.Column("request_id", sa.String(36), nullable=True))
    op.add_column("armory_postings", sa.Column("request_hash", sa.String(64), nullable=True))
    op.create_index(
        "uq_armory_postings_request",
        "armory_postings",
        ["created_by_id", "request_id"],
        unique=True,
        sqlite_where=sa.text("request_id IS NOT NULL"),
    )

    op.create_table(
        "armory_paper_files",
        sa.Column(
            "posting_id", sa.Integer(), sa.ForeignKey("armory_postings.id"), primary_key=True
        ),
        sa.Column("path", sa.Text(), nullable=False),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("media_type", sa.String(64), nullable=False),
        sa.Column("size", sa.Integer(), nullable=False),
        sa.Column("uploaded_at", sa.DateTime(), nullable=False),
        sa.Column("uploaded_by_id", sa.Integer(), sa.ForeignKey("users.id"), nullable=False),
    )


def downgrade() -> None:
    _refuse_several_firearms()

    for table in NAMED_TABLES:
        op.drop_index(f"uq_{table}_name", table_name=table)
    op.drop_index("uq_armory_postings_request", table_name="armory_postings")
    with op.batch_alter_table("armory_postings", table_kwargs=AUTOINCREMENT) as batch:
        batch.drop_column("request_hash")
        batch.drop_column("request_id")

    op.execute(
        "UPDATE armory_assignments "
        "SET kit_id = (SELECT id FROM armory_kits WHERE code = 'equipment') WHERE kit_id IS NULL"
    )
    # Handings after 0147 never maintain the flag, so rebuild it from the open lines.
    op.execute(
        "UPDATE armory_assignments SET firearm_open = "
        f"posting_id IN (SELECT line.assignment_id {OPEN_FIREARMS})"
    )
    with op.batch_alter_table("armory_assignments") as batch:
        batch.alter_column("kit_id", existing_type=sa.Integer(), nullable=False)
    op.create_index(
        "uq_armory_assignments_open_firearm",
        "armory_assignments",
        [sa.text("coalesce(holder_employee_id, supervisor_employee_id)")],
        unique=True,
        sqlite_where=sa.text("firearm_open = 1"),
    )

    _split_names("armory_safes")
    with op.batch_alter_table("armory_safes", table_kwargs=AUTOINCREMENT) as batch:
        batch.add_column(sa.Column("vehicle_site_id", sa.Integer(), nullable=True))
        batch.add_column(sa.Column("duty_unit", sa.String(128), nullable=True))
        batch.add_column(sa.Column("duty_post", sa.String(128), nullable=True))
        batch.create_foreign_key(
            "fk_armory_safes_vehicle_site", "vehicle_sites", ["vehicle_site_id"], ["id"]
        )
        batch.create_check_constraint(
            "ck_armory_safes_duty_pair", "(duty_unit IS NULL) = (duty_post IS NULL)"
        )
    op.execute(
        "UPDATE armory_safes SET vehicle_site_id = "
        "(SELECT min(id) FROM vehicle_sites WHERE name_ar = armory_safes.work_site) "
        "WHERE id = (SELECT min(peer.id) FROM armory_safes peer "
        "WHERE peer.work_site = armory_safes.work_site)"
    )
    with op.batch_alter_table("armory_safes", table_kwargs=AUTOINCREMENT) as batch:
        batch.drop_column("work_site")
    _index_names("armory_safes")
    op.create_index(
        "uq_armory_safes_vehicle_site",
        "armory_safes",
        ["vehicle_site_id"],
        unique=True,
        sqlite_where=sa.text("vehicle_site_id IS NOT NULL"),
    )
    op.create_index(
        "uq_armory_safes_duty_path",
        "armory_safes",
        ["duty_unit", "duty_post"],
        unique=True,
        sqlite_where=sa.text("duty_unit IS NOT NULL"),
    )

    _split_names("armory_items")
    presets = import_module("app.db.migrations.versions.0126_armory").ITEMS
    op.get_bind().execute(
        # A keeper may have used the English name for another item since.
        sa.text(
            "UPDATE armory_items SET name_en = :en WHERE preset_key = :key AND name_ar = :ar "
            "AND NOT EXISTS (SELECT 1 FROM armory_items peer "
            "WHERE peer.id != armory_items.id AND lower(peer.name_en) = lower(:en))"
        ),
        [{"key": key, "en": en, "ar": ar} for key, en, ar, *_ in presets],
    )
    _index_names("armory_items")

    op.drop_table("armory_paper_files")
