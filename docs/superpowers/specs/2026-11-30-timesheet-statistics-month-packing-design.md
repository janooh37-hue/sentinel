# Time Sheet Client Statistics Month Packing

**Status:** Accepted 2026-11-30; supersedes the [2026-08-23 statistics compensation spec](2026-08-23-timesheet-client-statistics-compensation-design.md).

## Scope

The office’s September STATISTICS paper groups the whole month’s leave below the contracted-post line. Main’s per-day compensation and Drivers’ per-employee filler did not match that layout. Main now derives live Client Statistics by packing actual monthly totals, Drivers’ leave included; the Drivers statistics print every day as manned. Real attendance (`codes`) is unchanged.

## The line and row order

The line is the existing `post_count` boundary from `timesheet_periods`: on Main, block 1 is rows 1 through `post_count`; block 2 is every row below. `post_count` is one value per month, so the line belongs to Main; Drivers (two or three rows) has no rows below it.

Printed order is unchanged: designation `rank_order`, then the numeric part of the employee ID. The lowest pay grades are the lowest-ranked designations in **Settings → Designation order**.

## Monthly packing rule

1. Count `AL`, `SL ` (the wire value has a trailing space), `AB`, and `TR` from real attendance over **all Main rows**, above and below the line, **plus all Drivers rows** for the same month.
2. In block 1, write `P` for every in-month day except the fixed cells: `NG`, `-` (off roster), and `X` (red block, not billed). Those cells and `None` (blank past month end) stay as-is in both blocks.
3. In block 2, visit rows in printed order and days from day 1 to the last day of the month within each row. Skip fixed cells without using up any leave totals. Across row boundaries, write all `AL`, then all `SL `, then all `AB`, then all `TR`. Write `P` in every remaining free cell. The block-2 employees’ own non-fixed attendance codes are overwritten in statistics, not in attendance.

Without overflow, the monthly total of each of the four packed codes over Main and Drivers together is conserved on Main’s statistics. Per-day totals are not conserved, and the packed codes do not identify the employees who took leave.

## Overflow

If the four combined totals exceed the number of free cells in Main’s block 2, fill every free cell in packing order and raise a blocking month-level issue on Main:

| Field | Value |
| --- | --- |
| `kind` | `stat_overflow` |
| `employee_id` | `""` (no employee is named) |
| `count` | Number of leave days that did not fit |
| `detail` | `N leave days do not fit below the line. Lower the post count.` (`N` is `count`) |

`TimesheetIssue.count` is `int | null` and is `null` for all other issue kinds. Overflow blocks export and close like other blocking issues: the preflight checks both sheets, so a Main overflow blocks the whole month. The Drivers sheet never raises it.

## Worked example

Six rows in a 30-day month, with the line after row 3 and no fixed cells in block 2. The full sheet has `AL` × 40, `SL ` × 10, `AB` × 5, and `TR` × 7. Block 2 has 3 × 30 = 90 free cells: 62 are used for leave and the remaining 28 become `P`.

| Printed row | Statistics, in day order |
| --- | --- |
| 4 | `AL` × 30 |
| 5 | `AL` × 10, `SL ` × 10, `AB` × 5, `TR` × 5 |
| 6 | `TR` × 2, `P` × 28 |

## Drivers, API, and sealed months

Drivers statistics print `P` on every in-month day except the fixed cells (`NG`, `-`, `X`) and `None` past month end; every Drivers row reports `stat_block` 1. Their leave is not lost: it is counted into Main’s totals and packed below Main’s line (user decision, 2026-11-30, chosen over a separate Drivers post count). Migration 0126 drops the obsolete `timesheet_stat_fillers` table. `TimesheetPeriodPatch` no longer accepts `fillers`; the period PATCH body contains only `post_count`. `TimesheetRow` no longer exposes `stat_filler`, and `TimesheetFillerUpdate` is removed.

The backend derives live `stat_codes` for the grid and XLSX. Sealed months keep their frozen `stat_codes`; the new derivation does not rewrite them.
