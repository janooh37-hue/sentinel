"""Build the single canonical General Book table template.

The normal no-table document already exists as the "no template" path.  This
builder starts from that real document so the table version keeps the exact
letterhead, logos, page setup, closing, author block, and footer.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.core.base_book_template import BASE_TABLE, build_table_template
from app.core.book_template_retokenize import validate_book_template

_BACKEND = Path(__file__).resolve().parents[1]


def build_templates(output_dir: Path) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    build_table_template(_BACKEND / "templates", output_dir / BASE_TABLE)
    (output_dir / "base_text.docx").unlink(missing_ok=True)


def check_templates(output_dir: Path) -> bool:
    path = output_dir / BASE_TABLE
    if not path.is_file():
        return False
    try:
        validate_book_template(path)
    except ValueError:
        return False
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output_dir", nargs="?")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    if args.output_dir:
        out = Path(args.output_dir)
    else:
        from app.config import get_settings

        out = get_settings().data_dir / "book_templates"

    if args.check:
        if check_templates(out):
            print(f"OK: {BASE_TABLE} is present and valid in {out}")
            return 0
        print(f"FAIL: {BASE_TABLE} is missing or invalid in {out}", file=sys.stderr)
        return 1

    build_templates(out)
    print(f"Built {BASE_TABLE} in {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
